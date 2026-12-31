'use strict';

/**
 * 桥接轮次的共享核心：会话/挂起/回填/续流，一次实现，两个通道复用。
 *
 * 通道差异全部收敛到 adapter：
 *   begin()            本轮开始（写首帧）
 *   text(piece)        正文增量
 *   thought(piece)     思考增量
 *   park(toolCall)     把运行时请求的工具交给宿主执行（Chat: tool_calls / Responses: function_call）
 *   finish()           正常收尾
 *   error(err)         失败收尾（保留已输出内容）
 *   end()              关闭流
 *
 * 适配器只负责“怎么把一件事说给宿主听”，不关心状态机。
 */

const { createHash } = require('node:crypto');
// Computed only on disconnect or when checking a receipt, not on ordinary tool legs.
const replayDigest = req => createHash('sha256').update(JSON.stringify(req)).digest('hex');

/**
 * @param {object} deps 网关内部能力
 * @param {Map} deps.bridges 会话键 → 桥接状态
 * @param {() => Promise<string>} deps.ensureBridgeServer 回环 MCP 地址
 * @param {Function} deps.sessionFor
 * @param {Function} deps.prompt
 * @param {Function} deps.policyForRequest
 * @param {Function} deps.usageFor
 * @param {Function} deps.log
 * @param {object} deps.acp
 * @param {Function} deps.projectTools
 */
function createBridgeTurn(deps) {
  const {
    bridges, ensureBridgeServer, ensureRuntime, sessionFor, prompt, policyForRequest,
    usageFor, log, acp, projectTools, flatten, getConfig, lastUserImages, lastUserDocs,
    promptImagesFor, promptDocsFor, freshTurnUserMessages, retryContinuePrompt, acceptRefillObservation,
    seedSessionStats, waitPromptIdle, isSessionBusy, recycleWedgedSession,
    canCoalesceUserTurn, syncSessionUserTurn, hasCompactionChanged, hydrateToolMessages, validateTurnBudget,
    extractHostRuntimeReminders: depExtractHostReminders, isHostEphemeralReminderMessage: depIsHostEphemeralMsg,
    getAllowedRoots, getPersistedTimeline, getPersistedDeliveries, rememberDeliveries, isFalsePositiveFilterError, rotatePoisonedSession, countTokens, rememberBridgeTools, getBridgeTools,
  } = deps;
  const BUILTIN = require('./config.js').BUILTIN_BRIDGE_GUIDANCE;
  const { now: diagnosticNow } = require('./diagnostics.js');
  const { summarizeToolSignatures, buildToolResultContent } = require('./bridge.js');
  const contextFallback = require('./context.js');
  const readHostReminders = depExtractHostReminders || contextFallback.extractHostRuntimeReminders;
  const checkHostEphemeralMsg = depIsHostEphemeralMsg || contextFallback.isHostEphemeralReminderMessage;
  const isNonEphemeralUser = (m) => Boolean(m?.role === 'user' && !checkHostEphemeralMsg(m) &&
    !contextFallback.isCompactionSummary(m) && !contextFallback.isSummaryControl(m));
  const stripTrailingEphemeral = (msgs) => {
    if (!Array.isArray(msgs) || msgs.length === 0) return [];
    let end = msgs.length;
    while (end > 0) {
      const cur = msgs[end - 1];
      if (!cur || cur.role === 'system' || cur.role === 'developer' || checkHostEphemeralMsg(cur)) end -= 1;
      else break;
    }
    return end === msgs.length ? msgs : msgs.slice(0, end);
  };
  const COALESCE_MS = 32;
  const TASK_COALESCE_MS = 65;
  const MAX_COALESCE_MS = 180;
  const DEFAULT_CONTINUE_TEXT = retryContinuePrompt || '请继续完成上一条请求（若此前已执行部分步骤，请直接基于已有上下文与结果继续，无需重复开头）。';


  function estimateTokens(text, round = true) {
    return typeof countTokens === 'function' ? countTokens(text, round) : 0;
  }

  function syncPendingDelta(s) {
    if (!s || typeof s !== 'object') return 0;
    const total = Math.max(0, Math.round((s.pendingPreCallTokens || 0) + (s.pendingToolResultTokens || 0)));
    s.pendingDeltaTokens = total;
    return total;
  }

  function resetPendingDelta(s) {
    if (!s || typeof s !== 'object') return;
    s.pendingPreCallTokens = 0;
    s.pendingToolResultTokens = 0;
    s.pendingDeltaTokens = 0;
    s.initialPromptTokens = 0;
    s.currentStepHasOfficialUsage = false;
    s.awaitingPostToolModelCall = false;
  }
  function sleepAbortableLocal(ms, shouldStop, registerAbort = null) {
    if (typeof shouldStop === 'function' && shouldStop()) return Promise.resolve(false);
    if (!ms || ms <= 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let settled = false;
      let unregister = null;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        if (typeof unregister === 'function') {
          try { unregister(); } catch { /* ignore */ }
        }
        resolve(ok);
      };
      const start = Date.now();
      const timer = setInterval(() => {
        if (typeof shouldStop === 'function' && shouldStop()) {
          finish(false);
          return;
        }
        if (Date.now() - start >= ms) {
          finish(true);
        }
      }, Math.min(100, Math.max(15, Math.floor(ms / 4))));
      timer.unref?.();
      if (typeof registerAbort === 'function') {
        unregister = registerAbort(() => finish(false));
      }
    });
  }

  /**
   * 提示层引导：让模型优先用桥接工具。
   * 前缀缓存对齐（Prefix Cache Alignment）：
   * 对工具列表进行稳定字母排序并统一使用 \n 换行，确保跨请求字节级一致，最大化复用 TPU KV Cache。
   */
  function guidanceFor(tools) {
    if (!Array.isArray(tools) || tools.length === 0) return '';
    const sorted = [...tools].sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    const names = sorted.map((t) => `pi-bridge_${t.name}`);
    if (!names.length) return '';
    const rawCustom = String((typeof getConfig === 'function' && getConfig().bridgeGuidance) || '').trim();
    const isDefaultGuidance = !rawCustom || rawCustom === BUILTIN;
    const custom = rawCustom || BUILTIN;
    const rendered = custom.replaceAll('{tools}', names.join('、')).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!rendered) return '';
    const sigSummary = isDefaultGuidance ? summarizeToolSignatures(sorted) : '';
    return sigSummary ? `${rendered}\n${sigSummary}\n\n` : `${rendered}\n\n`;
  }

  function lastUserText(messages) {
    const found = [...messages].reverse().find((m) => isNonEphemeralUser(m));
    return String((found && found.content) || '');
  }

  function isSkippedSteerToolResult(msg, formatToolResult) {
    if (!msg || msg.role !== 'tool') return false;
    const raw = typeof formatToolResult === 'function' ? formatToolResult(msg) : String(msg.content || '');
    return String(raw || '').trim() === 'Skipped because new user input is waiting.';
  }

  function extractCleanTrailingToolBatch(rawMessages, expectedToolIds) {
    const messages = stripTrailingEphemeral(rawMessages);
    if (!Array.isArray(messages) || !Array.isArray(expectedToolIds) || expectedToolIds.length === 0) return null;
    const n = expectedToolIds.length;
    if (messages.length >= n + 1) {
      const tailTools = messages.slice(messages.length - n);
      const idsMatch = tailTools.every((m, idx) =>
        m && m.role === 'tool' && String(m.toolCallId || m.tool_call_id || '') === expectedToolIds[idx] &&
        !m.images?.length && !m.documents?.length && !isSkippedSteerToolResult(m)
      );
      if (idsMatch) {
        const prevOne = messages[messages.length - n - 1];
        if (
          prevOne && prevOne.role === 'assistant' &&
          Array.isArray(prevOne.toolCalls) && prevOne.toolCalls.length === n &&
          prevOne.toolCalls.every((c, idx) => c && String(c.id || '') === expectedToolIds[idx])
        ) {
          return tailTools;
        }
        if (n >= 2 && messages.length >= 2 * n) {
          const prevMany = messages.slice(messages.length - 2 * n, messages.length - n);
          if (prevMany.every((a, idx) =>
            a && a.role === 'assistant' && !String(a.content || '').trim() &&
            Array.isArray(a.toolCalls) && a.toolCalls.length === 1 &&
            String(a.toolCalls[0]?.id || '') === expectedToolIds[idx]
          )) {
            return tailTools;
          }
        }
      }
    }
    if (n >= 2 && messages.length >= 2 * n) {
      const slice = messages.slice(messages.length - 2 * n);
      const collected = [];
      let ok = true;
      for (let idx = 0; idx < n; idx += 1) {
        const a = slice[idx * 2];
        const t = slice[idx * 2 + 1];
        if (
          !a || a.role !== 'assistant' || !Array.isArray(a.toolCalls) || a.toolCalls.length !== 1 ||
          String(a.toolCalls[0]?.id || '') !== expectedToolIds[idx] ||
          !t || t.role !== 'tool' || String(t.toolCallId || t.tool_call_id || '') !== expectedToolIds[idx] ||
          t.images?.length || t.documents?.length || isSkippedSteerToolResult(t)
        ) {
          ok = false;
          break;
        }
        collected.push(t);
      }
      if (ok) return collected;
    }
    return null;
  }

  function latestSummaryIndex(messages) {
    if (!Array.isArray(messages)) return -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m) continue;
      if (contextFallback.isCompactionSummary(m) || contextFallback.isBranchSummary(contextFallback.contentText(m.content))) return i;
    }
    return -1;
  }

  function incrementalPrompt(messages, formatToolResult) {
    if (!Array.isArray(messages) || messages.length === 0) return '';
    const summaryIdx = latestSummaryIndex(messages);
    let lastUserIdx = -1;
    for (let i = messages.length - 1; i > summaryIdx; i -= 1) {
      if (isNonEphemeralUser(messages[i])) { lastUserIdx = i; break; }
    }
    if (lastUserIdx < 0) {
      const pureTools = [];
      for (const m of messages.slice(summaryIdx + 1)) {
        if (m && m.role === 'tool' && !isSkippedSteerToolResult(m, formatToolResult)) {
          const out = typeof formatToolResult === 'function' ? formatToolResult(m) : String(m.content || '');
          if (out) pureTools.push(out);
        }
      }
      return pureTools.length > 0
        ? `${DEFAULT_CONTINUE_TEXT}\n\n[宿主已完成工具执行结果]\n${pureTools.join('\n---\n')}`
        : '';
    }
    const trailingUsers = [];
    for (let i = lastUserIdx; i > summaryIdx; i -= 1) {
      const m = messages[i];
      if (!m) continue;
      if (isNonEphemeralUser(m)) trailingUsers.unshift(m);
      else if (m.role === 'assistant' || m.role === 'tool') break;
    }
    const base = trailingUsers
      .map((m) => String(m.content || '').trim())
      .filter(Boolean)
      .join('\n\n') || String(messages[lastUserIdx].content || '');
    if (lastUserIdx === messages.length - 1) return base;
    const trailingTools = [];
    for (let i = lastUserIdx + 1; i < messages.length; i += 1) {
      const m = messages[i];
      if (m && m.role === 'tool' && !isSkippedSteerToolResult(m, formatToolResult)) {
        const out = typeof formatToolResult === 'function' ? formatToolResult(m) : String(m.content || '');
        if (out) trailingTools.push(out);
      }
    }
    if (trailingTools.length === 0) return base;
    return `${base}\n\n[宿主已完成工具执行结果]\n${trailingTools.join('\n---\n')}`;
  }

  function clearParked(bridge, reason = '对话已中断或被新消息替代') {
    if (!bridge) return;
    bridge.activeConcreteModel = '';
    if (bridge.parkTimer) { clearTimeout(bridge.parkTimer); bridge.parkTimer = null; }
    const list = Array.isArray(bridge.parked) ? bridge.parked.splice(0) : [];
    if (list.length > 0) {
      bridge.lastClearedToolIds = new Set(list.map((it) => String((it && it.toolCallId) || '')).filter(Boolean));
      bridge.lastClearedTools = new Map(
        list
          .filter((it) => it && it.toolCallId)
          .map((it) => [String(it.toolCallId), String(it.rawName || it.name || 'tool')])
      );
    }
    for (const item of list) {
      try { item.resolve({ content: [{ type: 'text', text: reason }], isError: true }); } catch { /* ignore */ }
    }
  }

  function isNewUserTurn(messages) {
    const clean = stripTrailingEphemeral(messages);
    if (clean.length === 0) return false;
    return isNonEphemeralUser(clean[clean.length - 1]);
  }

  /**
   * 执行一轮（可能因工具调用而挂起；下一轮请求会带结果回来）。
   * @returns {Promise<'done'|'paused'|'error'>}
   */
  async function run({ key, req, messages, stats, cfg, model, effort, adapter, matchToolResult, toolResultText }) {
    const url = await ensureBridgeServer();
    // 每个对话一个带键的端点：MCP 请求回来时靠它定位到正确的桥接状态
    const bridgeUrl = `${url}?k=${encodeURIComponent(key)}`;

    const incomingTools = projectTools(req.tools);
    const existingBridge = bridges.get(key) || null;
    const cachedTools = typeof getBridgeTools === 'function' ? getBridgeTools(key) : [];
    const tools = incomingTools.length > 0
      ? incomingTools
      : ((existingBridge && Array.isArray(existingBridge.tools) && existingBridge.tools.length > 0)
        ? existingBridge.tools
        : (Array.isArray(cachedTools) && cachedTools.length > 0 ? cachedTools : incomingTools));
    if (tools.length > 0 && typeof rememberBridgeTools === 'function') rememberBridgeTools(key, tools);
    if (typeof hydrateToolMessages === 'function') hydrateToolMessages(messages, key, existingBridge);
    const hostReminders = readHostReminders(messages, req);
    const preCompactionChanged = typeof hasCompactionChanged === 'function' && Boolean(hasCompactionChanged(key, messages));
    if (typeof validateTurnBudget === 'function') {
      validateTurnBudget(key, messages, req, { forceReplay: preCompactionChanged });
    }
    let bridge = existingBridge;
    if (!bridge) {
      bridge = { parked: [], parkTimer: null, waiting: true, tools, sessionId: null, lastText: '', gen: 0, activeStats: null, currentTask: null, abortListeners: new Set(), toolBurstCount: 0, lastParkAt: 0, lastBudgetSid: '', lastDeliveredBudgetReminder: '' };
      bridges.set(key, bridge);
    }
    if (preCompactionChanged) {
      bridge.lastDeliveredBudgetReminder = '';
    }
    if (!Array.isArray(bridge.parked)) bridge.parked = bridge.parked ? [bridge.parked] : [];
    if (!(bridge.abortListeners instanceof Set)) bridge.abortListeners = new Set();
    if (!(bridge.openRounds instanceof Set)) bridge.openRounds = new Set();
    const notifyBridgeAbort = () => {
      for (const fn of [...bridge.abortListeners]) {
        try { fn(); } catch { /* ignore */ }
      }
    };
    bridge.abortCooldown = notifyBridgeAbort;
    const myReqSeq = (bridge.reqSeq = (bridge.reqSeq || 0) + 1);
    const isLatestReq = () => bridge.reqSeq === myReqSeq;
    bridge.tools = tools;
    bridge.adapter = adapter;
    bridge.currentLegEmittedThought = false;
    // Text can reach this request only after its continuation has been accepted.
    bridge.textAdapter = null;
    bridge.latestMessages = messages;
    bridge.latestReq = req;
    // This receipt belongs to this HTTP response, not to bridge.adapter (which can
    // change on arrival) or activeStats (which belongs to the originating ACP prompt).
    const observationLeg = { observation: stats.observation, receipt: stats.observationReceipt || '', closed: false };
    if (typeof seedSessionStats === 'function') seedSessionStats(key, stats);
    if (stats.task) {
      if (!stats.task.sessionId && bridge.sessionId) stats.task.sessionId = bridge.sessionId;
      stats.task.active = true;
    }
    const currentStats = () => {
      if (typeof seedSessionStats === 'function') seedSessionStats(key, stats);
      if (bridge.activeStats) {
        if (Number.isFinite(bridge.activeStats.contextUsed) && bridge.activeStats.contextUsed > 0) stats.contextUsed = bridge.activeStats.contextUsed;
        if (Number.isFinite(bridge.activeStats.contextSize) && bridge.activeStats.contextSize > 0) stats.contextSize = bridge.activeStats.contextSize;
        if (Number.isFinite(bridge.activeStats.pendingPreCallTokens)) stats.pendingPreCallTokens = bridge.activeStats.pendingPreCallTokens;
        if (Number.isFinite(bridge.activeStats.pendingToolResultTokens)) stats.pendingToolResultTokens = bridge.activeStats.pendingToolResultTokens;
        if (Number.isFinite(bridge.activeStats.pendingDeltaTokens)) stats.pendingDeltaTokens = bridge.activeStats.pendingDeltaTokens;
        stats.turnUsage = bridge.activeStats.turnUsage || null;
        for (const field of ['usagePromptCount', 'usageHasTools', 'usageWatermark', 'usageWatermarkFolded', 'usageMultipleUpdates', 'parkedBatches', 'hasInjectedCarryover', 'sessionContextDiverged']) stats[field] = bridge.activeStats[field];
        stats.isBridgedTurn = bridge.activeStats.isBridgedTurn;
        for (const field of ['legOutputTokens', 'legThoughtTokens']) stats[field] = bridge.activeStats[field] || 0;
      }
      return stats;
    };
    const addPreCallDelta = (tokens) => {
      const inc = Math.max(0, Number(tokens) || 0);
      if (inc <= 0) return;
      const target = bridge.activeStats || stats;
      target.pendingPreCallTokens = Math.max(0, target.pendingPreCallTokens || 0) + inc;
      const nextTotal = syncPendingDelta(target);
      if (target !== stats) {
        stats.pendingPreCallTokens = target.pendingPreCallTokens;
        stats.pendingDeltaTokens = nextTotal;
      }
    };
    const addToolResultDelta = (tokens, markBatchComplete = false) => {
      const inc = Math.max(0, Math.round(Number(tokens) || 0));
      const target = bridge.activeStats || stats;
      if (inc > 0) {
        target.pendingToolResultTokens = Math.max(0, Math.round(target.pendingToolResultTokens || 0)) + inc;
      }
      if (markBatchComplete) {
        target.awaitingPostToolModelCall = true;
        target.currentStepHasOfficialUsage = false;
      }
      const nextTotal = syncPendingDelta(target);
      if (target !== stats) {
        stats.pendingToolResultTokens = target.pendingToolResultTokens;
        stats.pendingDeltaTokens = nextTotal;
      }
    };
    // 挂起期间运行时在等宿主执行工具，看门狗必须知道（否则 180 秒的等待会被当成卡死）
    stats.parked = () => Array.isArray(bridge.parked) && bridge.parked.length > 0;
    let settle;
    let finished = false;
    const roundDone = new Promise((resolve) => { settle = resolve; });
    const roundEntry = {
      seq: myReqSeq,
      close: (reason) => {
        if (!finished) {
          finished = true;
          bridge.openRounds.delete(roundEntry);
          observationLeg.closed = true;
          settle(reason);
        }
      },
    };
    bridge.openRounds.add(roundEntry);
    try {
    const closeRound = roundEntry.close;
    bridge.closeRound = closeRound;
    const supersedeOlderRounds = (reason = 'steered') => {
      for (const entry of [...bridge.openRounds]) {
        if (entry.seq < myReqSeq) {
          try { entry.close(reason); } catch { /* ignore */ }
        }
      }
    };
    adapter.begin();
    const modelKey = `${model || ''}::${effort || ''}`;
    let coalescedUserNote = '';
    let cancelledMatchedOutputs = [];
    let preMatched = null;

    // One memory-only receipt per lane. Only an actually interrupted HTTP response
    // may arm it; a changed or completed request cannot opt into a shorter replay.
    const retry = bridge.refillRetry;
    bridge.refillRetry = null;
    const armOnDisconnect = (sid, toolIdsInput, generation) => {
      const toolIds = (Array.isArray(toolIdsInput) ? toolIdsInput : [toolIdsInput]).map((id) => String(id || '')).filter(Boolean);
      if (toolIds.length === 0) return;
      stats.task?.onCancel?.(() => {
        if (isLatestReq() && bridge.gen === generation && bridge.sessionId === sid && bridges.get(key) === bridge) {
          bridge.refillRetry = { sessionId: sid, modelKey, toolId: toolIds[0], toolIds, digest: replayDigest(req) };
        }
      });
    };
    if (bridge.parked.length > 0) {
      const matched = [];
      const remaining = [];
      let lastMatchedIdx = -1;
      for (const item of bridge.parked) {
        let matchedMsg = null;
        let matchedIdx = -1;
        if (Array.isArray(messages)) {
          for (let i = 0; i < messages.length; i += 1) {
            const m = messages[i];
            if (!m || m.role !== 'tool') continue;
            const tid = m.tool_call_id || m.toolCallId || '';
            if (String(tid) === String(item.toolCallId)) {
              matchedMsg = m;
              matchedIdx = i;
              break;
            }
          }
        }
        if (!matchedMsg && typeof matchToolResult === 'function') {
          matchedMsg = matchToolResult(messages, item.toolCallId);
        }
        if (matchedMsg) {
          matched.push({ item, msg: matchedMsg });
          if (matchedIdx > lastMatchedIdx) lastMatchedIdx = matchedIdx;
        } else {
          remaining.push(item);
        }
      }
      preMatched = { matched, remaining, lastMatchedIdx };
      const compactionChanged = typeof hasCompactionChanged === 'function' && Boolean(hasCompactionChanged(key, messages));
      if (compactionChanged || isNewUserTurn(messages)) {
        const trailingSlice = lastMatchedIdx >= 0 && Array.isArray(messages) ? messages.slice(lastMatchedIdx + 1) : messages;
        const sliceHasAttachments = Array.isArray(trailingSlice) && trailingSlice.some((m) => m && (
          (Array.isArray(m.images) && m.images.length > 0) ||
          (Array.isArray(m.documents) && m.documents.length > 0)
        ));
        const hasNewImages = sliceHasAttachments || (typeof lastUserImages === 'function' && lastUserImages(messages).length > 0);
        const hasNewDocs = sliceHasAttachments || (typeof lastUserDocs === 'function' && lastUserDocs(messages).length > 0);
        const hasSkippedSteerResult = matched.some(({ msg }) => isSkippedSteerToolResult(msg, toolResultText));
        const canCoalesce =
          !bridge.resuming &&
          !compactionChanged &&
          !hasSkippedSteerResult &&
          matched.length > 0 &&
          remaining.length === 0 &&
          !hasNewImages &&
          !hasNewDocs &&
          (!bridge.lastModelKey || bridge.lastModelKey === modelKey) &&
          (typeof canCoalesceUserTurn !== 'function' || canCoalesceUserTurn(key, messages, req));
        if (canCoalesce) {
          const trailingUsers = [];
          if (lastMatchedIdx >= 0 && Array.isArray(messages)) {
            for (let i = lastMatchedIdx + 1; i < messages.length; i += 1) {
              if (isNonEphemeralUser(messages[i]) && messages[i].content) {
                trailingUsers.push(String(messages[i].content));
              }
            }
          }
          if (trailingUsers.length === 0) {
            const fallbackUser = lastUserText(messages);
            if (fallbackUser) trailingUsers.push(fallbackUser);
          }
          coalescedUserNote = trailingUsers.join('\n\n').trim();
          log(`桥接：检测到挂起工具已有宿主结果且用户补充继续指令，合并回填至在途会话（零取消续推，对话 ${String(key).slice(0, 12)}）`);
        } else {
          if (matched.length > 0) {
            cancelledMatchedOutputs = matched
              .filter(({ msg }) => !isSkippedSteerToolResult(msg, toolResultText))
              .map(({ item, msg }) => `[${item.rawName || item.name}]\n${toolResultText(msg)}`);
          }
          if (typeof validateTurnBudget === 'function') {
            validateTurnBudget(key, messages, req, { forceReplay: Boolean(compactionChanged) });
          }
          if (compactionChanged && typeof rememberDeliveries === 'function') {
            rememberDeliveries(key, messages, req);
          }
          log(`桥接：检测到${compactionChanged ? '阶段压缩续跑' : '用户新提问/修改分支'}，中断上一轮挂起工具并切换到最新输入（对话 ${String(key).slice(0, 12)}）`);
          bridge.gen = (bridge.gen || 0) + 1;
          notifyBridgeAbort();
          clearParked(bridge, compactionChanged ? '当前会话已完成阶段压缩，重置底层会话' : '用户在轮中补充或改变方向');
          preMatched = null;
          supersedeOlderRounds('steered');
          bridge.running = false;
          if (compactionChanged && bridge.activeStats) {
            bridge.activeStats.turnUsage = null;
            resetPendingDelta(bridge.activeStats);
          }
          if (bridge.sessionId) {
            const targetSid = bridge.sessionId;
            try { acp.notify('session/cancel', { sessionId: targetSid }); } catch { /* ignore */ }
            if (typeof waitPromptIdle === 'function') {
              await waitPromptIdle(targetSid, compactionChanged ? '释放挂起轮次（当前会话已完成阶段压缩）' : '用户轮中改变方向', 1500);
            } else {
              try { if (typeof acp.abandon === 'function') acp.abandon('session/prompt', compactionChanged ? '释放挂起轮次（当前会话已完成阶段压缩）' : '用户轮中改变方向', targetSid); } catch { /* ignore */ }
            }
            if (compactionChanged) bridge.sessionId = null;
          }
        }
      }
    } else if (preCompactionChanged || isNewUserTurn(messages)) {
      if (bridge.lastClearedTools instanceof Map && bridge.lastClearedTools.size > 0 && Array.isArray(messages)) {
        for (const m of messages) {
          if (!m || m.role !== 'tool') continue;
          const tid = String(m.tool_call_id || m.toolCallId || '');
          if (tid && bridge.lastClearedTools.has(tid) && !isSkippedSteerToolResult(m, toolResultText)) {
            cancelledMatchedOutputs.push(`[${bridge.lastClearedTools.get(tid)}]\n${toolResultText(m)}`);
          }
        }
        bridge.lastClearedTools = null;
      }
      const compactionChanged = typeof hasCompactionChanged === 'function' && Boolean(hasCompactionChanged(key, messages));
      const hasOlderOpenRound = [...bridge.openRounds].some((r) => r.seq < myReqSeq);
      const isBusy = Boolean(
        hasOlderOpenRound ||
        bridge.running ||
        (bridge.sessionId && typeof isSessionBusy === 'function' && isSessionBusy(bridge.sessionId))
      );
      if (compactionChanged || isBusy) {
        if (typeof validateTurnBudget === 'function') {
          validateTurnBudget(key, messages, req, { forceReplay: Boolean(compactionChanged) });
        }
        if (compactionChanged && typeof rememberDeliveries === 'function') {
          rememberDeliveries(key, messages, req);
        }
      }
      if (isBusy) {
        log(`桥接：检测到${compactionChanged ? '阶段压缩续跑' : '用户轮中补充或改变方向（Steering）'}，中断上一轮生成并切换到最新输入（对话 ${String(key).slice(0, 12)}）`);
        bridge.gen = (bridge.gen || 0) + 1;
        notifyBridgeAbort();
        clearParked(bridge, compactionChanged ? '当前会话已完成阶段压缩，重置底层会话' : '用户在轮中补充或改变方向');
        supersedeOlderRounds('steered');
        bridge.running = false;
        if (compactionChanged && bridge.activeStats) {
          bridge.activeStats.turnUsage = null;
          resetPendingDelta(bridge.activeStats);
        }
        if (bridge.sessionId) {
          const targetSid = bridge.sessionId;
          try { acp.notify('session/cancel', { sessionId: targetSid }); } catch { /* ignore */ }
          if (typeof waitPromptIdle === 'function') {
            await waitPromptIdle(targetSid, compactionChanged ? '释放挂起轮次（当前会话已完成阶段压缩）' : '用户轮中改变方向', 1500);
          } else {
            try { if (typeof acp.abandon === 'function') acp.abandon('session/prompt', compactionChanged ? '释放挂起轮次（当前会话已完成阶段压缩）' : '用户轮中改变方向', targetSid); } catch { /* ignore */ }
          }
          if (compactionChanged) bridge.sessionId = null;
        }
      }
    } else {
      const hasOlderOpenRound = [...bridge.openRounds].some((r) => r.seq < myReqSeq);
      const isBusy = Boolean(
        hasOlderOpenRound ||
        bridge.running ||
        (bridge.sessionId && typeof isSessionBusy === 'function' && isSessionBusy(bridge.sessionId))
      );
      if (isBusy) {
        if (typeof validateTurnBudget === 'function') {
          validateTurnBudget(key, messages, req, { forceReplay: false });
        }
        log(`桥接：检测到同会话工具轮重试时上一轮底层请求尚未收尾，释放残留会话锁后继续（对话 ${String(key).slice(0, 12)}）`);
        bridge.gen = (bridge.gen || 0) + 1;
        notifyBridgeAbort();
        clearParked(bridge, '上一轮请求已中断，切换至最新重试请求');
        supersedeOlderRounds('cancelled');
        bridge.running = false;
        if (bridge.sessionId) {
          const targetSid = bridge.sessionId;
          try { acp.notify('session/cancel', { sessionId: targetSid }); } catch { /* ignore */ }
          let abandoned = false;
          if (typeof waitPromptIdle === 'function') {
            abandoned = Boolean(await waitPromptIdle(targetSid, '释放中断残留的底层会话锁', 1500));
          } else {
            try {
              if (typeof acp.abandon === 'function') {
                abandoned = Number(acp.abandon('session/prompt', '释放中断残留的底层会话锁', targetSid)) > 0;
              }
            } catch { /* ignore */ }
          }
          if (abandoned && typeof recycleWedgedSession === 'function') {
            await recycleWedgedSession(key, targetSid, '上一轮中断后底层会话未响应取消');
          }
        }
      }
    }

    const flushPark = () => {
      bridge.parkTimer = null;
      if (!bridge.parked || bridge.parked.length === 0) return;
      bridge.lastParkAt = Date.now();
      bridge.lastParkCount = bridge.parked.length;
      bridge.turnToolActivity = true;
      // 挂起前先把这一轮已经产生的叙述发出去，否则用户只看到工具调用
      const pendingText = bridge.lastText || '';
      const names = bridge.parked.map((p) => p.name).join(',');
      const targetStats = bridge.activeStats || stats;
      if (targetStats.awaitingPostToolModelCall) {
        targetStats.pendingPreCallTokens = Math.max(0, Math.round((targetStats.pendingPreCallTokens || 0) + (targetStats.pendingToolResultTokens || 0)));
        targetStats.pendingToolResultTokens = 0;
        targetStats.awaitingPostToolModelCall = false;
        syncPendingDelta(targetStats);
      }
      targetStats.parkedBatches = (targetStats.parkedBatches || 0) + 1;
      targetStats.legTools = (targetStats.legTools || 0) + 1;
      targetStats.unreportedModelCalls = (targetStats.unreportedModelCalls || 0) + 1;
      targetStats.sessionContextDiverged = true;
      targetStats.finalLegAligned = false;
      if (!targetStats.currentStepHasOfficialUsage) {
        for (const p of bridge.parked) {
          if (p && !p._deltaCounted) {
            p._deltaCounted = true;
            const argStr = p.args !== undefined ? JSON.stringify(p.args) : '';
            addPreCallDelta(estimateTokens(p.rawName || p.name || '') + estimateTokens(argStr) + 6);
          }
        }
      } else {
        for (const p of bridge.parked) {
          if (p) p._deltaCounted = true;
        }
      }
      for (const p of bridge.parked) if (p && !p._outputCounted) {
        p._outputCounted = true;
        targetStats.legOutputTokens = (targetStats.legOutputTokens || 0) + estimateTokens(p.args === undefined ? '' : JSON.stringify(p.args));
      }
      targetStats.currentStepHasOfficialUsage = false;
      const parkedUsage = usageFor(bridge.lastPrompt || '', pendingText, '', currentStats());
      targetStats.diagnostics?.park(parkedUsage.context_used || 0, bridge.parked.length);
      flushText();
      current().park(bridge.parked, parkedUsage, pendingText);
      targetStats.legOutputTokens = 0;
      targetStats.legThoughtTokens = 0;
      bridge.lastText = pendingText.slice(bridge.deliveredTextLength || 0);
      bridge.deliveredTextLength = 0;
      bridge.currentLegEmittedThought = false;
      bridge.textAdapter = null;
      if (bridge.activeStats) {
        bridge.activeStats.legText = 0;
        bridge.activeStats.parkedName = names;
        if (bridge.activeStats.limiterLease && typeof bridge.activeStats.limiterLease.releaseForPark === 'function') {
          bridge.activeStats.limiterLease.releaseForPark();
        }
      }
      log(`桥接：运行时请求工具 ${names}（对话 ${String(key).slice(0, 12)}，共 ${bridge.parked.length} 个，已随附正文 ${pendingText.length} 字）→ 交给宿主执行`);
      stats.parkedName = names;
      closeRound('paused');
    };
    let parkBatchStart = 0;
    bridge.onPark = () => {
      if (!bridge.parked || bridge.parked.length === 0 || finished) return;
      const now = Date.now();
      if (!bridge.parkTimer) {
        parkBatchStart = now;
      } else {
        if (now - parkBatchStart >= MAX_COALESCE_MS) return;
        clearTimeout(bridge.parkTimer);
      }
      // 微批防抖窗口（普通工具 65ms，子代理 Task 并发派发 120ms，封顶 300ms）：合并运行时逐个派发的并行 tools/call
      const hasTaskCall = bridge.parked.some((p) => p && (p.name === 'Task' || p.rawName === 'Task'));
      const targetWindow = hasTaskCall ? TASK_COALESCE_MS : COALESCE_MS;
      const waitMs = Math.max(8, Math.min(targetWindow, MAX_COALESCE_MS - (now - parkBatchStart)));
      bridge.parkTimer = setTimeout(() => {
        parkBatchStart = 0;
        flushPark();
      }, waitMs);
      bridge.parkTimer.unref?.();
    };

    // 续流是另一个 HTTP 请求：事件必须发给当前轮的 adapter，而不是发起这轮的那个
    const current = () => bridge.adapter || adapter;
    // The cursor belongs to lastText, not to an HTTP adapter. Late chunks stay
    // buffered while parked or partially refilled, and a failed write never
    // advances the prefix. Generation changes reset both buffer and cursor.
    const flushText = () => {
      const target = bridge.textAdapter;
      const text = bridge.lastText || '';
      const tail = text.slice(bridge.deliveredTextLength || 0);
      if (!target || !tail) return;
      if (target.text(tail, usageFor(bridge.lastPrompt || '', text, '', currentStats())) === true) {
        bridge.deliveredTextLength = text.length;
      }
    };

    const runPrompt = async (promptText, myGen) => {
      const isCurrent = () => bridge.gen === myGen && (!bridges.has(key) || bridges.get(key) === bridge);
      if (typeof ensureRuntime === 'function') await ensureRuntime();
      if (!isCurrent() || Boolean(stats.task && stats.task.cancelled)) {
        throw Object.assign(new Error('Prompt superseded during runtime startup'), { code: 'PROMPT_CANCELLED' });
      }
      if (!bridges.has(key)) bridges.set(key, bridge);
      if (Array.isArray(bridge.tools) && bridge.tools.length > 0 && typeof rememberBridgeTools === 'function') {
        rememberBridgeTools(key, bridge.tools);
      }
      let concreteModel;
      let prepared;
      try {
        concreteModel = await acp.resolveModel(model, effort);
        prepared = await sessionFor(concreteModel, messages, req, [{ type: 'http', name: 'pi-bridge', url: bridgeUrl, headers: [] }]);
      } catch (prepErr) {
        if (prepErr && (prepErr.code === 'MODEL_SWITCH_FAILED' || prepErr.code === 'MODEL_UNAVAILABLE' || prepErr.code === 'CONTEXT_BUDGET_EXCEEDED')) throw prepErr;
        // 模型发现未完成时 session/new 会先由 sessionFor 创建，随后在 sessionFor 内部由 session/new 补充 availableModels；
        // 如果 resolveModel 首次因模型发现未就绪推断了错误 ID 导致 switchModel 报错，重新 resolve 一次重试建连
        if (acp.discovery && acp.discovery.groups && acp.discovery.groups.size > 0) {
          const nextModel = await acp.resolveModel(model, effort);
          if (nextModel && nextModel !== concreteModel) {
            concreteModel = nextModel;
            prepared = await sessionFor(concreteModel, messages, req, [{ type: 'http', name: 'pi-bridge', url: bridgeUrl, headers: [] }]);
          } else {
            throw prepErr;
          }
        } else {
          throw prepErr;
        }
      }
      if (!isCurrent()) {
        throw Object.assign(new Error('Prompt superseded during session preparation'), { code: 'PROMPT_CANCELLED' });
      }
      if (!prepared.resume) {
        stats.contextUsed = 0;
        delete stats.contextSize;
        delete stats.usageWatermark;
        stats.usageWatermarkFolded = false;
        stats.finalLegAligned = false;
        stats.sessionContextDiverged = false;
        stats.turnUsage = null;
        resetPendingDelta(stats);
        if (bridge.activeStats && bridge.activeStats !== stats) {
          bridge.activeStats.contextUsed = 0;
          delete bridge.activeStats.contextSize;
          delete bridge.activeStats.usageWatermark;
          bridge.activeStats.usageWatermarkFolded = false;
          bridge.activeStats.finalLegAligned = false;
          bridge.activeStats.sessionContextDiverged = false;
          bridge.activeStats.turnUsage = null;
          resetPendingDelta(bridge.activeStats);
        }
      }
      if (!bridges.has(key)) bridges.set(key, bridge);
      bridge.sessionId = prepared.sessionId;
      bridge.activeConcreteModel = concreteModel;
      stats.observationRoute = { leg: observationLeg };
      bridge.running = true;
      bridge.activeStats = stats;
      bridge.currentTask = stats.task || null;
      stats.bridge = bridge;
      if (prepared.turnSig) stats.turnSig = prepared.turnSig;
      if (Array.isArray(prepared.nextUserHistory)) stats.nextUserHistory = prepared.nextUserHistory;
      bridge.lastModelKey = modelKey;
      stats.parked = () => Array.isArray(bridge.parked) && bridge.parked.length > 0;
      stats.releaseOrphanedPark = (reason) => {
        if (!isCurrent()) return;
        const hadPendingParkTimer = Boolean(bridge.parkTimer);
        bridge.gen = (bridge.gen || 0) + 1;
        notifyBridgeAbort();
        clearParked(bridge, reason || '挂起等待宿主回填超时');
        bridge.running = false;
        if (hadPendingParkTimer && typeof bridge.closeRound === 'function') {
          try { bridge.closeRound('error'); } catch { /* ignore */ }
        }
      };
      stats.isCancelled = () => !isCurrent() || Boolean(bridge.currentTask && bridge.currentTask.cancelled);
      stats.registerAbort = (cb) => {
        bridge.abortListeners.add(cb);
        const taskOff = bridge.currentTask && typeof bridge.currentTask.onCancel === 'function'
          ? bridge.currentTask.onCancel(cb)
          : null;
        return () => {
          bridge.abortListeners.delete(cb);
          if (typeof taskOff === 'function') taskOff();
        };
      };
      if (stats.task) {
        stats.task.sessionId = prepared.sessionId;
        stats.task.active = true;
      }
      if (prepared.stagedCompactionSig !== undefined) stats.stagedCompactionSig = prepared.stagedCompactionSig;
      if (prepared.stagedSystemSig !== undefined) stats.stagedSystemSig = prepared.stagedSystemSig;
      if (prepared.stagedTurnCompactionCount !== undefined) stats.stagedTurnCompactionCount = prepared.stagedTurnCompactionCount;
      if (prepared.stagedTurnCompactionSig !== undefined) stats.stagedTurnCompactionSig = prepared.stagedTurnCompactionSig;
      if (prepared.stagedTurnLastHumanFp !== undefined) stats.stagedTurnLastHumanFp = prepared.stagedTurnLastHumanFp;
      if (prepared.stagedTurnHumanCount !== undefined) stats.stagedTurnHumanCount = prepared.stagedTurnHumanCount;
      if (prepared.stagedSessionCompactionCount !== undefined) stats.stagedSessionCompactionCount = prepared.stagedSessionCompactionCount;
      if (prepared.stagedTurnStartedAt !== undefined) stats.stagedTurnStartedAt = prepared.stagedTurnStartedAt;
      if (prepared.stagedTurnTodoState !== undefined) stats.stagedTurnTodoState = prepared.stagedTurnTodoState;
      if (Array.isArray(prepared.stagedUserTimeline)) stats.stagedUserTimeline = prepared.stagedUserTimeline;
      if (Array.isArray(prepared.stagedDeliveries)) stats.stagedDeliveries = prepared.stagedDeliveries;
      stats.hasInjectedCarryover = Boolean(prepared.hasInjectedCarryover);
      stats.sessionContextDiverged = Boolean(prepared.sessionContextDiverged);
      if (prepared.stagedSeenFullHistory) stats.stagedSeenFullHistory = true;
      stats.preparedSid = prepared.sessionId;
      stats.preparedKey = prepared.key || key;
      // 新会话重放上下文与最近交付；续会话只发增量。
      const persistedTimeline = Array.isArray(prepared.userTimeline) ? prepared.userTimeline : (typeof getPersistedTimeline === 'function' ? getPersistedTimeline(key) : []);
      const persistedDeliveries = Array.isArray(prepared.recentDeliveries) ? prepared.recentDeliveries : (typeof getPersistedDeliveries === 'function' ? getPersistedDeliveries(key) : []);
      const effectiveReminders = prepared.hostReminders || hostReminders;
      if (!prepared.resume && typeof flatten === 'function') {
        promptText = (typeof prepared.initialFlat === 'string' && prepared.preparedMessages === messages && cancelledMatchedOutputs.length === 0)
          ? prepared.initialFlat
          : flatten(messages, { persistedTimeline, persistedDeliveries, collectedDeliveries: Array.isArray(prepared.recentDeliveries) ? prepared.recentDeliveries : undefined, compactionRound: prepared.compactionRound, sessionCompactionCount: prepared.sessionCompactionCount, turnStartedAt: prepared.turnStartedAt, todoState: prepared.todoState, req });
        bridge.lastBudgetSid = prepared.sessionId || '';
        bridge.lastDeliveredBudgetReminder = effectiveReminders.budgetText || '';
      }
      else if (prepared.resume) {
        const freshBudget = (
          effectiveReminders.budgetText &&
          (bridge.lastBudgetSid !== (prepared.sessionId || '') || bridge.lastDeliveredBudgetReminder !== effectiveReminders.budgetText)
        ) ? effectiveReminders.budgetText : '';
        if (freshBudget) {
          bridge.lastBudgetSid = prepared.sessionId || '';
          bridge.lastDeliveredBudgetReminder = effectiveReminders.budgetText;
        }
        let matchedDisconnectRetry = false;
        if (retry && retry.sessionId === prepared.sessionId && retry.modelKey === modelKey) {
          const retryIds = Array.isArray(retry.toolIds) && retry.toolIds.length > 0
            ? retry.toolIds
            : (retry.toolId ? [retry.toolId] : []);
          const retryBatch = retryIds.length > 0 ? extractCleanTrailingToolBatch(messages, retryIds) : null;
          if (retryBatch && retry.digest === replayDigest(req)) {
            matchedDisconnectRetry = true;
            // The last tool batch might not have reached ACP when the socket closed. Replay only
            // the in-doubt batch intact, not all results since the last user message; never reexecute a tool.
            if (retryBatch.length === 1) {
              const last = retryBatch[0];
              promptText = `${DEFAULT_CONTINUE_TEXT}\n\n[已执行的最后一个工具 ${last.toolName || 'tool'} 的结果]\n${toolResultText(last)}`;
            } else {
              const formattedBatch = retryBatch.map((m) => `[${m.toolName || 'tool'}]\n${toolResultText(m)}`).join('\n---\n');
              promptText = `${DEFAULT_CONTINUE_TEXT}\n\n[已执行的最后一批工具结果]\n${formattedBatch}`;
            }
            const extraNotices = [freshBudget, effectiveReminders.recoveryText].filter(Boolean).join('\n\n');
            if (extraNotices) promptText = `${promptText}\n\n${extraNotices}`;
            armOnDisconnect(prepared.sessionId, retryIds, myGen);
          }
        }
        if (!matchedDisconnectRetry) {
          const isFreshUser = !prepared.deduplicatedRetry && isNewUserTurn(messages);
          if (isFreshUser && Array.isArray(messages)) {
            const freshUsers = typeof freshTurnUserMessages === 'function'
              ? freshTurnUserMessages(prepared, messages, { includeBranchSummary: true })
              : (() => {
                const summaryIdx = latestSummaryIndex(messages);
                const indexedUsers = [];
                for (let i = 0; i < messages.length; i += 1) {
                  if (isNonEphemeralUser(messages[i])) indexedUsers.push({ m: messages[i], i });
                }
                if (Number.isFinite(prepared.prevUserCount) && prepared.prevUserCount > 0 && indexedUsers.length > prepared.prevUserCount) {
                  return indexedUsers
                    .slice(prepared.prevUserCount)
                    .filter(({ m, i }) => summaryIdx < 0 || i > summaryIdx || (i === summaryIdx && contextFallback.isBranchSummary(contextFallback.contentText(m.content))))
                    .map((x) => x.m);
                }
                return [];
              })();
            const freshCombined = freshUsers
              .map((m) => String(m.content || '').trim())
              .filter(Boolean)
              .join('\n\n');
            const freshHasMedia = freshUsers.some((m) => (Array.isArray(m.images) && m.images.length > 0) || (Array.isArray(m.documents) && m.documents.length > 0));
            if (freshCombined) promptText = freshCombined;
            else if (freshHasMedia) promptText = '';
          }
          if (effectiveReminders.recoveryText) {
            const recoveryPayload = [freshBudget, effectiveReminders.recoveryText].filter(Boolean).join('\n\n');
            if (isFreshUser) {
              const parts = [];
              if (cancelledMatchedOutputs.length > 0) {
                parts.push(`[上一轮本地已执行但中断未回传的工具结果]\n${cancelledMatchedOutputs.join('\n---\n')}`);
              }
              if (promptText) parts.push(promptText);
              if (recoveryPayload && !promptText.includes(recoveryPayload)) parts.push(recoveryPayload);
              promptText = parts.join('\n\n');
            } else {
              promptText = cancelledMatchedOutputs.length > 0
                ? `[上一轮本地已执行但中断未回传的工具结果]\n${cancelledMatchedOutputs.join('\n---\n')}\n\n${recoveryPayload}`
                : recoveryPayload;
            }
          } else if (prepared.deduplicatedRetry) {
            promptText = cancelledMatchedOutputs.length > 0
              ? `${DEFAULT_CONTINUE_TEXT}\n\n[上一轮本地已执行但中断未回传的工具结果]\n${cancelledMatchedOutputs.join('\n---\n')}`
              : DEFAULT_CONTINUE_TEXT;
            if (freshBudget) promptText = `${promptText}\n\n${freshBudget}`;
          } else {
            if (cancelledMatchedOutputs.length > 0) {
              promptText = `[上一轮本地已执行但中断未回传的工具结果]\n${cancelledMatchedOutputs.join('\n---\n')}\n\n${promptText}`;
            }
            if (freshBudget && !promptText.includes(freshBudget)) {
              promptText = promptText ? `${promptText}\n\n${freshBudget}` : freshBudget;
            }
          }
        }
      }
      const policy = policyForRequest(cfg.toolPolicy, req).policy;
      const images = typeof promptImagesFor === 'function'
        ? promptImagesFor(prepared, messages)
        : (typeof lastUserImages === 'function' ? lastUserImages(messages) : []);
      const docs = typeof promptDocsFor === 'function'
        ? promptDocsFor(prepared, messages)
        : (typeof lastUserDocs === 'function' ? lastUserDocs(messages) : []);
      stats.isResumedPrompt = Boolean(prepared.resume);
      stats.isBridgedTurn = true;
      stats.usagePromptCount = 0;
      stats.usageHasTools = false;
      stats.usageMultipleUpdates = false;
      delete stats.usageWatermark;
      stats.usageWatermarkFolded = false;
      stats.finalLegAligned = false;
      stats.legOutputTokens = 0;
      stats.legThoughtTokens = 0;
      stats.legThought = 0;
      stats.legTools = 0;
      resetPendingDelta(stats);
      bridge.activeStats = stats;
      let turnEmittedText = false;
      let turnEmittedThought = false;
      const hasTurnActivity = () => Boolean(
        turnEmittedText ||
        turnEmittedThought ||
        bridge.turnToolActivity ||
        (bridge.lastText || '').trim() ||
        (Array.isArray(bridge.parked) && bridge.parked.length > 0) ||
        (stats.parkedBatches || 0) > 0 ||
        (stats.turnBridgedTools || 0) > 0 ||
        (stats.turnTools || 0) > 0 ||
        (stats.roundTools || 0) > 0 ||
        stats.usageHasTools ||
        (stats.turnThoughtChunks || 0) > 0 ||
        (stats.turnTextChars || 0) > 0,
      );
      stats.hasTurnActivity = hasTurnActivity;
      const handleStreamUpdate = (u) => {
        if (!u || !isCurrent()) return;
        if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.text) {
          if (stats.isCancelled() && /^(?:\r?\n)*The request was cancelled by the client\.?\s*$/.test(u.content.text)) {
            return;
          }
          turnEmittedText = true;
          if (!stats.currentStepHasOfficialUsage) {
            addPreCallDelta(estimateTokens(u.content.text, false));
          }
          stats.legOutputTokens += estimateTokens(u.content.text, false);
          bridge.lastText = (bridge.lastText || '') + u.content.text;
          flushText();
          return;
        }
        if (u.sessionUpdate === 'agent_thought_chunk' && u.content && u.content.text) {
          turnEmittedThought = true;
          if (!stats.currentStepHasOfficialUsage) {
            addPreCallDelta(estimateTokens(u.content.text, false));
          }
          stats.legThoughtTokens += estimateTokens(u.content.text, false);
          bridge.currentLegEmittedThought = true;
          current().thought(u.content.text);
          return;
        }
        if (u.sessionUpdate === 'gateway_keepalive') {
          current().keepalive?.();
        }
      };
      let promptResult = null;
      try {
        try {
          // 前缀缓存对齐：首轮注入规范化工具引导词作为固定锚点；续会话（resume）时直接复用已有会话上下文，避免重复注入破坏前缀缓存
          const prefix = !prepared.resume ? guidanceFor(tools) : '';
          const fullPrompt = prefix ? (prefix + promptText) : promptText;
          const promptMediaTokens = Array.isArray(images) ? images.length * 258 : 0;
          const initPromptTokens = estimateTokens(fullPrompt) + promptMediaTokens;
          if (!prepared.resume && !(stats.contextUsed > 0)) {
            stats.initialPromptTokens = initPromptTokens;
          }
          addPreCallDelta(initPromptTokens);
          promptResult = await prompt(prepared.sessionId, fullPrompt, handleStreamUpdate, images, docs, stats, policy, concreteModel);
        } catch (firstErr) {
          const activeCfgNow = (typeof getConfig === 'function' ? getConfig() : cfg) || {};
          const maxFilterRetries = Math.max(0, Number(activeCfgNow.contentFilterMaxRetries ?? 2));
          const isReloadLost = Boolean(firstErr && firstErr.code === 'RUNTIME_RELOAD_LOST_SESSION');
          const isFilterSalvage =
            !isReloadLost &&
            maxFilterRetries >= 2 &&
            typeof isFalsePositiveFilterError === 'function' &&
            isFalsePositiveFilterError(firstErr) &&
            typeof rotatePoisonedSession === 'function';
          const turnBusy = hasTurnActivity();
          const canSalvageReload = isReloadLost && !turnBusy;
          const canSalvageFilter =
            isFilterSalvage &&
            !(bridge.lastText || '').trim() &&
            !bridge.currentLegEmittedThought &&
            !(Array.isArray(bridge.parked) && bridge.parked.length > 0) &&
            !((stats.turnTools || 0) > 0);
          const canSalvageSession =
            (canSalvageReload || canSalvageFilter) &&
            isCurrent() &&
            !stats.task?.cancelled &&
            typeof flatten === 'function';
          if (!canSalvageSession) {
            if (isReloadLost && turnBusy) {
              firstErr.code = 'ACP_CONNECTION_LOST';
            }
            throw firstErr;
          }
          if (isReloadLost) {
            log(`桥接：运行时自愈重启后原会话足迹无法还原，自动新建会话重放完整上下文续接（对话 ${String(key).slice(0, 12)}）`);
            clearParked(bridge, '运行时自愈重建会话');
          } else {
            log(`桥接：当前会话历史轨迹持续触发上游安全过滤器误判，自动轮换纯净会话并脱敏挽救任务结果（对话 ${String(key).slice(0, 12)}）`);
            if (typeof current().keepalive === 'function') {
              current().keepalive('🛡️ 历史轨迹触发上游安全过滤器误判，正在自动轮换纯净会话并脱敏续接结果…\n');
            }
            clearParked(bridge, '安全过滤误判轮换纯净会话');
            await rotatePoisonedSession(key, prepared.sessionId);
          }
          if (!isCurrent()) {
            throw Object.assign(new Error('Prompt superseded during filter salvage'), { code: 'PROMPT_CANCELLED' });
          }
          const latestMessages = Array.isArray(bridge.latestMessages) && bridge.latestMessages.length > 0 ? bridge.latestMessages : messages;
          const latestReq = bridge.latestReq || req;
          const latestTools = Array.isArray(bridge.tools) && bridge.tools.length > 0 ? bridge.tools : tools;
          if (!bridges.has(key)) bridges.set(key, bridge);
          if (latestTools.length > 0 && typeof rememberBridgeTools === 'function') rememberBridgeTools(key, latestTools);
          const salvaged = await sessionFor(concreteModel, latestMessages, latestReq, [{ type: 'http', name: 'pi-bridge', url: bridgeUrl, headers: [] }]);
          bridge.sessionId = salvaged.sessionId;
          bridge.activeConcreteModel = concreteModel;
          bridge.running = true;
          if (stats.task) {
            stats.task.sessionId = salvaged.sessionId;
            stats.task.active = true;
          }
          if (salvaged.turnSig) stats.turnSig = salvaged.turnSig;
          if (Array.isArray(salvaged.nextUserHistory)) stats.nextUserHistory = salvaged.nextUserHistory;
          if (salvaged.stagedCompactionSig !== undefined) stats.stagedCompactionSig = salvaged.stagedCompactionSig;
          if (salvaged.stagedSystemSig !== undefined) stats.stagedSystemSig = salvaged.stagedSystemSig;
          if (salvaged.stagedTurnCompactionCount !== undefined) stats.stagedTurnCompactionCount = salvaged.stagedTurnCompactionCount;
          if (salvaged.stagedTurnCompactionSig !== undefined) stats.stagedTurnCompactionSig = salvaged.stagedTurnCompactionSig;
          if (salvaged.stagedTurnLastHumanFp !== undefined) stats.stagedTurnLastHumanFp = salvaged.stagedTurnLastHumanFp;
          if (salvaged.stagedTurnHumanCount !== undefined) stats.stagedTurnHumanCount = salvaged.stagedTurnHumanCount;
          if (salvaged.stagedSessionCompactionCount !== undefined) stats.stagedSessionCompactionCount = salvaged.stagedSessionCompactionCount;
          if (salvaged.stagedTurnStartedAt !== undefined) stats.stagedTurnStartedAt = salvaged.stagedTurnStartedAt;
          if (salvaged.stagedTurnTodoState !== undefined) stats.stagedTurnTodoState = salvaged.stagedTurnTodoState;
          if (Array.isArray(salvaged.stagedUserTimeline)) stats.stagedUserTimeline = salvaged.stagedUserTimeline;
          if (Array.isArray(salvaged.stagedDeliveries)) stats.stagedDeliveries = salvaged.stagedDeliveries;
          stats.hasInjectedCarryover = Boolean(salvaged.hasInjectedCarryover);
          stats.sessionContextDiverged = Boolean(salvaged.sessionContextDiverged);
          if (salvaged.stagedSeenFullHistory) stats.stagedSeenFullHistory = true;
          stats.preparedSid = salvaged.sessionId;
          stats.preparedKey = salvaged.key || key;
          delete stats.contextSize;
          delete stats.usageWatermark;
          stats.usageWatermarkFolded = false;
          stats.finalLegAligned = false;
          stats.turnUsage = null;
          resetPendingDelta(stats);
          if (!isReloadLost) stats.skipInSessionFilterRetry = true;
          stats.isResumedPrompt = false;
          const salvageTimeline = typeof getPersistedTimeline === 'function' ? getPersistedTimeline(key) : persistedTimeline;
          const salvageDeliveries = typeof getPersistedDeliveries === 'function' ? getPersistedDeliveries(key) : persistedDeliveries;
          const sanitizedFlat = flatten(latestMessages, { persistedTimeline: salvageTimeline, persistedDeliveries: salvageDeliveries, filterSafe: !isReloadLost, compactionRound: salvaged.compactionRound, sessionCompactionCount: salvaged.sessionCompactionCount, turnStartedAt: salvaged.turnStartedAt, todoState: salvaged.todoState });
          const salvagePrefix = guidanceFor(latestTools);
          const salvagePrompt = salvagePrefix ? (salvagePrefix + sanitizedFlat) : sanitizedFlat;
          const salvageImages = typeof promptImagesFor === 'function' ? promptImagesFor(salvaged, latestMessages) : images;
          const salvageDocs = typeof promptDocsFor === 'function' ? promptDocsFor(salvaged, latestMessages) : docs;
          const salvageMediaTokens = Array.isArray(salvageImages) ? salvageImages.length * 258 : 0;
          const salvageInitTokens = estimateTokens(salvagePrompt) + salvageMediaTokens;
          stats.initialPromptTokens = salvageInitTokens;
          addPreCallDelta(salvageInitTokens);
          bridge.waiting = true;
          promptResult = await prompt(salvaged.sessionId, salvagePrompt, handleStreamUpdate, salvageImages, salvageDocs, stats, policy, concreteModel);
        }
        if (!isCurrent()) return;
        clearParked(bridge, '本轮已结束');
        flushText();
        const finalStopReason = (promptResult && promptResult.stopReason) || '';
        current().finish(usageFor(bridge.lastPrompt || '', bridge.lastText || '', '', currentStats()), bridge.lastText || '', finalStopReason);
        (bridge.closeRound || closeRound)('done');
      } finally {
        if (stats.task) stats.task.active = false;
        if (isCurrent()) {
          bridge.textAdapter = null;
          bridge.running = false;
          resetPendingDelta(stats);
          if (bridge.activeStats) {
            bridge.activeStats.turnUsage = null;
            resetPendingDelta(bridge.activeStats);
          }
        }
      }
    };

    let resumedFromPark = false;
    if (bridge.parked.length > 0) {
      const matched = preMatched ? preMatched.matched : [];
      const remaining = preMatched ? preMatched.remaining : [];
      if (!preMatched) {
        for (const item of bridge.parked) {
          const msg = matchToolResult(messages, item.toolCallId);
          if (msg) matched.push({ item, msg });
          else remaining.push(item);
        }
      }
      const hasUserMsg = Array.isArray(messages) && messages.slice(contextFallback.latestCompactionIndex(messages) + 1).some(isNonEphemeralUser);
      if (typeof hasCompactionChanged === 'function' && hasCompactionChanged(key, messages)) {
        // 当前通道挂起期间（含挂起 Task、批量工具回填未齐、无匹配旧 toolCallId 或宿主通过外部模型完成摘要）发生了真实阶段压缩：
        // 绝不能重发旧 tool_calls 或把结果塞回已膨胀的旧会话，必须立即释放旧挂起轮次并切换至压缩重建流。
        if (typeof validateTurnBudget === 'function') {
          validateTurnBudget(key, messages, req, { forceReplay: true });
        }
        log(`桥接：检测到当前会话已完成阶段压缩（挂起工具 ${bridge.parked.length} 个，已匹配结果 ${matched.length} 个），释放旧挂起轮次并切换至压缩重建流（对话 ${String(key).slice(0, 12)}）`);
        if (typeof rememberDeliveries === 'function') {
          rememberDeliveries(key, messages, req);
        }
        bridge.gen = (bridge.gen || 0) + 1;
        notifyBridgeAbort();
        clearParked(bridge, '当前会话已完成阶段压缩，重置底层会话');
        supersedeOlderRounds('steered');
        bridge.running = false;
        if (bridge.activeStats) {
          bridge.activeStats.turnUsage = null;
          resetPendingDelta(bridge.activeStats);
        }
        if (bridge.sessionId) {
          const targetSid = bridge.sessionId;
          try { acp.notify('session/cancel', { sessionId: targetSid }); } catch { /* ignore */ }
          if (typeof waitPromptIdle === 'function') {
            await waitPromptIdle(targetSid, '释放挂起轮次（当前会话已完成阶段压缩）');
          } else {
            try { if (typeof acp.abandon === 'function') acp.abandon('session/prompt', '释放挂起轮次（当前会话已完成阶段压缩）', targetSid); } catch { /* ignore */ }
          }
          bridge.sessionId = null;
        }
      } else if (matched.length === 0 && (isNewUserTurn(messages) || hasUserMsg)) {
        if (typeof validateTurnBudget === 'function') {
          validateTurnBudget(key, messages, req, { forceReplay: false });
        }
        // 用户在宿主中断了上一轮工具执行并直接发了新消息或修改提问重新发送：取消旧挂起并开启新一轮，绝不死循环重发旧 tool_calls
        log(`桥接：检测到新的用户提问或修改重新对话，放弃上一轮未回填的 ${remaining.length} 个挂起工具调用`);
        bridge.gen = (bridge.gen || 0) + 1;
        notifyBridgeAbort();
        clearParked(bridge, '用户已中断上一轮工具调用并开始新提问');
        supersedeOlderRounds('steered');
        bridge.running = false;
        if (bridge.sessionId) {
          const targetSid = bridge.sessionId;
          try { acp.notify('session/cancel', { sessionId: targetSid }); } catch { /* ignore */ }
          if (typeof waitPromptIdle === 'function') {
            await waitPromptIdle(targetSid, '用户已中断上一轮工具调用');
          } else {
            try { if (typeof acp.abandon === 'function') acp.abandon('session/prompt', '用户已中断上一轮工具调用', targetSid); } catch { /* ignore */ }
          }
        }
      } else {
        let refillModelMismatch = '';
        let refillModelError = null;
        if (bridge.activeConcreteModel && typeof acp.resolveModel === 'function') {
          try {
            const refillConcreteModel = await acp.resolveModel(model, effort);
            if (refillConcreteModel && refillConcreteModel !== bridge.activeConcreteModel) {
              refillModelMismatch = refillConcreteModel;
            }
          } catch (resolveErr) {
            refillModelError = resolveErr;
          }
        }
        if (refillModelError || (refillModelMismatch && (matched.length === 0 || remaining.length > 0))) {
          const rejectErr = refillModelError || Object.assign(
            new Error(`工具批量回填未完成时无法在途从 ${bridge.activeConcreteModel} 切换到 ${refillModelMismatch}`),
            { code: 'MODEL_SWITCH_FAILED' },
          );
          log(`桥接：拒绝在途不兼容的工具回填模型切换（${String(rejectErr.message).slice(0, 140)}）`);
          bridge.gen = (bridge.gen || 0) + 1;
          notifyBridgeAbort();
          clearParked(bridge, `工具回填模型校验失败：${String(rejectErr.message).slice(0, 100)}`);
          supersedeOlderRounds('error');
          bridge.running = false;
          if (bridge.sessionId) {
            const targetSid = bridge.sessionId;
            try { acp.notify('session/cancel', { sessionId: targetSid }); } catch { /* ignore */ }
            let abandoned = false;
            if (typeof waitPromptIdle === 'function') {
              abandoned = Boolean(await waitPromptIdle(targetSid, '工具回填模型校验失败', 1500));
            } else if (typeof acp.abandon === 'function') {
              try { abandoned = Number(acp.abandon('session/prompt', '工具回填模型校验失败', targetSid)) > 0; } catch { /* ignore */ }
            }
            if (abandoned && typeof recycleWedgedSession === 'function') {
              await recycleWedgedSession(key, targetSid, '工具回填模型校验失败后底层会话未响应取消');
            }
          }
          adapter.error(rejectErr, '');
          adapter.end();
          closeRound('error');
          return 'error';
        }
        if (refillModelMismatch) {
          if (typeof validateTurnBudget === 'function') {
            validateTurnBudget(key, messages, req, { forceReplay: false });
          }
          cancelledMatchedOutputs = matched
            .filter(({ msg }) => !isSkippedSteerToolResult(msg, toolResultText))
            .map(({ item, msg }) => `[${item.rawName || item.name}]\n${toolResultText(msg)}`);
          log(`桥接：检测到工具回填请求切换模型（${bridge.activeConcreteModel} → ${refillModelMismatch}），取消挂起轮次并切换模型续跑（对话 ${String(key).slice(0, 12)}）`);
          bridge.gen = (bridge.gen || 0) + 1;
          notifyBridgeAbort();
          clearParked(bridge, `工具回填切换模型至 ${refillModelMismatch}`);
          supersedeOlderRounds('steered');
          bridge.running = false;
          if (bridge.activeStats) {
            bridge.activeStats.turnUsage = null;
            resetPendingDelta(bridge.activeStats);
          }
          if (bridge.sessionId) {
            const targetSid = bridge.sessionId;
            try { acp.notify('session/cancel', { sessionId: targetSid }); } catch { /* ignore */ }
            let abandoned = false;
            if (typeof waitPromptIdle === 'function') {
              abandoned = Boolean(await waitPromptIdle(targetSid, '工具回填切换模型', 1500));
            } else if (typeof acp.abandon === 'function') {
              try { abandoned = Number(acp.abandon('session/prompt', '工具回填切换模型', targetSid)) > 0; } catch { /* ignore */ }
            }
            if (abandoned && typeof recycleWedgedSession === 'function') {
              await recycleWedgedSession(key, targetSid, '工具回填切换模型后底层会话未响应取消');
            }
          }
        } else if (matched.length === 0) {
          log(`桥接：没有找到 ${remaining.map((p) => p.toolCallId).join(',')} 的结果，重发工具调用`);
        current().park(remaining, usageFor('', '', '', currentStats()), '', true);
        adapter.end();
        closeRound('paused');
        return 'paused';
      } else {
        if (coalescedUserNote && typeof syncSessionUserTurn === 'function') {
          try { syncSessionUserTurn(key, messages, req); } catch (err) {
            if (err && err.code === 'CONTEXT_BUDGET_EXCEEDED') throw err;
          }
        }
        if (typeof rememberDeliveries === 'function') {
          rememberDeliveries(key, messages, req);
        }
        bridge.parked = remaining;
        if (bridge.activeStats) {
          bridge.activeStats.legText = 0;
          bridge.activeStats.legThought = 0;
          bridge.activeStats.legTools = 0;
        }
        const resumeGen = bridge.gen || 0;
        const activeCfg = (typeof getConfig === 'function' ? getConfig() : cfg) || {};
        const resumeDiagnostics = (bridge.activeStats || stats).diagnostics;
        const resumeStarted = remaining.length === 0 ? resumeDiagnostics?.startResume() : null;
        let throttleMs = 0;
        const isResumeAborted = () => Boolean(stats.task?.cancelled) || (bridge.gen || 0) !== resumeGen || !isLatestReq();
        const registerResumeAbort = (cb) => {
          bridge.abortListeners.add(cb);
          const taskOff = stats.task && typeof stats.task.onCancel === 'function' ? stats.task.onCancel(cb) : null;
          return () => {
            bridge.abortListeners.delete(cb);
            if (typeof taskOff === 'function') taskOff();
          };
        };
        if (remaining.length === 0) {
          bridge.toolBurstCount = (bridge.toolBurstCount || 0) + 1;
          const throttleThreshold = Number(activeCfg.highContextThrottleTokens ?? 160000);
          const throttleMinMs = Number(activeCfg.highContextThrottleMs ?? 0);
          const csNow = currentStats();
          const curUsed = Number(csNow.contextUsed || 0) + Number(csNow.pendingDeltaTokens || 0);
          if (throttleThreshold > 0 && throttleMinMs > 0 && curUsed >= throttleThreshold && bridge.toolBurstCount >= 4) {
            const delayMs = throttleMinMs;
            if (delayMs >= 150) {
              log(`桥接微节流：高上下文（${curUsed} tokens，连续第 ${bridge.toolBurstCount} 轮工具回填）平滑缓冲 ${delayMs}ms 以防瞬时 TPM 429`);
              const throttleStarted = diagnosticNow();
              await sleepAbortableLocal(delayMs, isResumeAborted, registerResumeAbort);
              throttleMs += diagnosticNow() - throttleStarted;
            }
          }
        }
        const resolveAbortedMatched = () => {
          const isOwnCancel = Boolean(stats.task?.cancelled) && (bridge.gen || 0) === resumeGen && isLatestReq();
          const abortReasonText = isOwnCancel ? '客户端断开连接（停止）' : '当前轮次已被新请求接管';
          for (const { item } of matched) {
            if (!item || item._abortResolved) continue;
            item._abortResolved = true;
            try { item.resolve({ content: [{ type: 'text', text: abortReasonText }], isError: true }); } catch { /* ignore */ }
          }
          return isOwnCancel;
        };
        const unregisterRootAbort = registerResumeAbort(() => {
          if (isResumeAborted()) resolveAbortedMatched();
        });
        let rootSpec = null;
        try {
          rootSpec = (!isResumeAborted() && typeof getAllowedRoots === 'function')
            ? await getAllowedRoots(messages)
            : null;
        } finally {
          unregisterRootAbort();
        }
        const allowedRoots = Array.isArray(rootSpec)
          ? rootSpec
          : (rootSpec && Array.isArray(rootSpec.roots) ? rootSpec.roots : []);
        const allowedCwd = (rootSpec && typeof rootSpec === 'object' && !Array.isArray(rootSpec) && typeof rootSpec.cwd === 'string')
          ? rootSpec.cwd
          : '';
        if (isResumeAborted()) {
          const isOwnCancel = resolveAbortedMatched();
          if (stats.task) stats.task.active = false;
          if (isOwnCancel) {
            bridge.gen = (bridge.gen || 0) + 1;
            notifyBridgeAbort();
            clearParked(bridge, '客户端断开连接（停止）');
            bridge.running = false;
            if (bridge.sessionId && activeCfg.cancelOnDisconnect !== false) {
              try { acp.notify('session/cancel', { sessionId: bridge.sessionId }); } catch { /* ignore */ }
            }
            adapter.end();
            closeRound('cancelled');
            return 'cancelled';
          }
          try { adapter.finish(usageFor('', '', '', stats), ''); } catch { /* ignore */ }
          adapter.end();
          closeRound('steered');
          return 'steered';
        }
        if (remaining.length === 0) {
          bridge.adapter = adapter;
          bridge.currentTask = stats.task || null;
          bridge.closeRound = closeRound;
          bridge.waiting = true;
          bridge.textAdapter = adapter;
          flushText();
        }
        const parkSid = bridge.sessionId || '';
        const freshParkBudget = (
          remaining.length === 0 &&
          hostReminders.budgetText &&
          (!parkSid || bridge.lastBudgetSid !== parkSid || bridge.lastDeliveredBudgetReminder !== hostReminders.budgetText)
        ) ? hostReminders.budgetText : '';
        const hostParkNotice = remaining.length === 0
          ? [freshParkBudget, hostReminders.recoveryText].filter(Boolean).join('\n\n')
          : '';
        let allPureTextBatch = !coalescedUserNote && !hostParkNotice && matched.length >= 1 && !remaining.length && bridge.lastParkCount === matched.length;
        const matchedIds = [];
        for (let idx = 0; idx < matched.length; idx += 1) {
          const { item, msg } = matched[idx];
          let resultText = toolResultText(msg);
          if (coalescedUserNote && idx === matched.length - 1) {
            resultText = `${resultText}\n\n[宿主本轮因工具连续报错已暂停自动重试，用户补充最新指示继续执行]\n${coalescedUserNote}`;
          }
          if (hostParkNotice && idx === matched.length - 1) {
            resultText = `${resultText}\n\n${hostParkNotice}`;
            if (freshParkBudget) {
              bridge.lastBudgetSid = parkSid;
              bridge.lastDeliveredBudgetReminder = hostReminders.budgetText;
            }
          }
          let fallbackInfo = null;
          const contentBlocks = buildToolResultContent(msg, {
            resultText,
            allowedRoots,
            toolCall: item,
            cwd: allowedCwd,
            onLocalImageFallback: (info) => { fallbackInfo = info; },
          });
          const imageCount = contentBlocks.filter((b) => b && b.type === 'image').length;
          const tidNow = String((msg && (msg.toolCallId || msg.tool_call_id)) || '');
          if (!tidNow || msg.images?.length || msg.documents?.length || contentBlocks.length !== 1 || contentBlocks[0].type !== 'text') {
            allPureTextBatch = false;
          } else {
            matchedIds.push(tidNow);
          }
          const isLastMatched = idx === matched.length - 1;
          if (item && !item._resultDeltaCounted) {
            item._resultDeltaCounted = true;
            addToolResultDelta(estimateTokens(resultText) + (imageCount * 258), isLastMatched && remaining.length === 0);
          } else if (isLastMatched && remaining.length === 0) {
            addToolResultDelta(0, true);
          }
          if (isLastMatched && remaining.length === 0 && resumeDiagnostics) {
            const cs = currentStats();
            resumeDiagnostics.resume(resumeStarted, throttleMs, matched.length, (cs.contextUsed || 0) + (cs.pendingDeltaTokens || 0));
          }
          if (isLastMatched && remaining.length === 0) {
            (bridge.activeStats || stats)?.touchBeat?.();
          }
          item.resolve({ content: contentBlocks });
          // Only the successful handoff of the complete matched tool batch opens
          // a new observation window. An HTTP arrival, roots lookup, or partial
          // batch reissue is not a new model step.
          if (isLastMatched && remaining.length === 0 && !finished && !isResumeAborted()) {
            acceptRefillObservation?.(item, observationLeg);
          }
          if (isLastMatched && allPureTextBatch && matchedIds.length === matched.length && extractCleanTrailingToolBatch(messages, matchedIds)) {
            armOnDisconnect(bridge.sessionId, matchedIds, resumeGen);
          }
          log(`桥接：已回填工具结果（${item.name}，${resultText.length} 字${imageCount > 0 ? `，含图片 ${imageCount} 张${fallbackInfo ? ' [本地白名单补齐]' : ''}` : ''}${coalescedUserNote && idx === matched.length - 1 ? '，已合并用户续推指令' : ''}${hostParkNotice && idx === matched.length - 1 ? '，已透传宿主原生提醒' : ''}）`);
        }
        if (remaining.length > 0) {
          // 批量工具调用只回填了一部分：把剩余未回填的继续挂给宿主执行
          if (stats.task) stats.task.active = false;
          current().park(remaining, usageFor('', '', '', currentStats()), '', true);
          adapter.end();
          closeRound('paused');
          return 'paused';
        }
        resumedFromPark = true;
        }
      }
    }

    if (!resumedFromPark) {
      if (!isLatestReq()) {
        closeRound('steered');
      } else if (stats.task?.cancelled) {
        closeRound('cancelled');
      } else {
        bridge.adapter = adapter;
        bridge.closeRound = closeRound;
        bridge.toolBurstCount = 0;
        bridge.turnToolActivity = false;
        bridge.lastPrompt = incrementalPrompt(messages, toolResultText);
        bridge.lastText = '';
        bridge.deliveredTextLength = 0;
        bridge.textAdapter = adapter;
        bridge.waiting = true;
        bridge.running = true;
        bridge.lastError = null;
        stats.turnUsage = null;
        bridge.activeStats = stats;
        const myGen = (bridge.gen = (bridge.gen || 0) + 1);
        runPrompt(bridge.lastPrompt, myGen).catch((error) => {
          if (bridge.gen !== myGen) return;
          bridge.lastError = error;
          bridge.running = false;
          notifyBridgeAbort();
          clearParked(bridge, `桥接轮次失败：${String(error && error.message).slice(0, 120)}`);
          log(`桥接轮次失败：${String(error.message).slice(0, 160)}`);
          flushText();
          current().error(error, bridge.lastText || '');
          (bridge.closeRound || closeRound)('error');
        });
      }
    }

      const reason = await roundDone;
      if (reason === 'steered') {
        try { adapter.finish(usageFor(bridge.lastPrompt || '', '', '', currentStats()), ''); } catch { /* ignore */ }
      }
      adapter.end();
      return reason;
    } finally {
      bridge.openRounds.delete(roundEntry);
      observationLeg.closed = true;
      if (stats.task) stats.task.active = false;
    }
  }

  return { run, guidanceFor, clearParked };
}

module.exports = { createBridgeTurn };
