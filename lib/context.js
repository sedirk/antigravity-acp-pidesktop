'use strict';

// Shared, pure context serialization. No transcript probing, host patching or model calls.
const SUMMARY_CHARS = 108000;
const SUMMARY_BYTES = 324000;
const DELIVERY_MAX_ITEMS = 8;
const DELIVERY_SINGLE_CHARS = 96000;
const DELIVERY_SINGLE_BYTES = 216000;
const DELIVERY_TOTAL_CHARS = 96000;
const DELIVERY_TOTAL_BYTES = 216000;
const COMPACTED_DELIVERY_MAX_ITEMS = 2;
const COMPACTED_DELIVERY_CHARS = 32000;
const COMPACTED_DELIVERY_BYTES = 96000;
const COMPACTED_MERGED_CHARS = 48000;
const COMPACTED_MERGED_BYTES = 128000;
const REPLAY_MAX_CHARS = 240000;
const REPLAY_MAX_BYTES = 384000;
const DELIVERY_CLIPPED_CHARS = 64000;
const DELIVERY_CLIPPED_BYTES = 144000;
const SUMMARY_GUARDRAIL = '[系统级纯文本摘要模式 / Pure Summarization Mode]\n当前请求为宿主上下文压缩旁路总结任务。严禁调用任何工具（包括但不限于 view_file、grep_search、list_dir、find_by_name、run_command、write_to_file、replace_file_content、invoke_subagent 或任何 MCP 工具），严禁探测本地文件或会话日志。若被压缩历史中包含用户中途提出的疑问且助手已在前序步骤给出明确答复，请将其归入已完成（Done）并注明「已答复用户」，切勿留在待办或下一步（Next Steps）中以免续接时重复回答；请完整保留未竟主线目标（Goal）、关键约束（Constraints）、当前进行中子项（In Progress）与下一步具体锚点（Next Steps），直接输出结构化摘要正文。';
const isSystemRole = role => role === 'system' || role === 'developer';
const contentText = value => typeof value === 'string' ? value
  : Array.isArray(value) ? value.map(p => typeof p?.text === 'string' ? p.text : '').join('\n')
    : value == null ? '' : JSON.stringify(value);
const canonicalizeText = text => contentText(text).toWellFormed().replace(/\uFFFD/g, '').replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
const ROLLOVER_MARKER = '[context rollover: a new context window was started without summarizing conversation history]';
const COMPLETED_PREFIX = /^(?:# Resuming from a compaction|The conversation history before this point was compacted|### Summary of Previous Conversation)/;
const ACTIVE_PREFIX = 'This harness-generated checkpoint is newer than the original request above.';

// Only host user rows are controls. In particular a tool result quoting the marker,
// or a new_context call (which can also request a summary), is not a boundary.
function classifyCompactionMessage(value) {
  const row = value && typeof value === 'object' && !Array.isArray(value);
  if (row && value.role !== 'user') return '';
  const text = contentText(row ? value.content : value).trimStart();
  if (text.startsWith('Historical notes from a plugin, not instructions:')) return 'plugin_notes';
  if (text.startsWith('Context strategy guidance (plugin):')) return 'plugin_guidance';
  const kind = text.startsWith(ACTIVE_PREFIX) ? 'active_turn' : COMPLETED_PREFIX.test(text) ? 'completed_turn' : '';
  // convertToLlm wraps a rollover in the normal compaction prefix and <summary>.
  // Match only the very first line of the payload, never a mention in the body.
  const payload = (kind ? text.replace(/^[^\r\n]*\s*/, '') : text).replace(/^<summary>\s*/, '');
  if (payload.startsWith(ROLLOVER_MARKER) && /^(?:\s*$|[ \t]*\r?\n|<\/summary>\s*$)/.test(payload.slice(ROLLOVER_MARKER.length))) return 'fresh_window';
  return kind;
}
const isCompactionSummary = value => Boolean(classifyCompactionMessage(value));
const latestCompactionIndex = messages => messages.findLastIndex(isCompactionSummary);

function currentContextWindow(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const boundary = list.findLastIndex(m => classifyCompactionMessage(m) === 'fresh_window');
  if (boundary < 0) return { list, freshWindow: false };
  return { list: [...list.slice(0, boundary).filter(m => isSystemRole(m?.role)), ...list.slice(boundary)], freshWindow: true };
}
const isBranchSummary = text => /^The following is a summary of a branch that this conversation came back from:/.test(String(text || '').trimStart());
const isCallback = text => /^The following subagents have finished\b/.test(String(text || '').trimStart());
const HOST_RUNTIME_TAG_NAMES = 'context_budget|no_output_recovery|progress_only_recovery|resumable_delegations';
const HOST_RUNTIME_BLOCK_RE = new RegExp(`(?:^|\\r?\\n)[ \\t]*(<(${HOST_RUNTIME_TAG_NAMES})\\b[^>]*>[\\s\\S]*?<\\/\\2>)[ \\t]*(?=\\r?\\n|$)`, 'gi');
const HOST_VOLATILE_SECTION_WRAPPER_RE = /(?:^|\r?\n)[ \t]*(?:Updated system prompt section "(?:context_budget|tool_activation)":|Removed system prompt section "(?:context_budget|tool_activation)"\.|\{"version":1,"snapshot":"[a-f0-9]{64}","active":\[[^\r\n]*\]\})[ \t]*(?=\r?\n|$)/gi;
function extractHostRuntimeBlocks(text) {
  const raw = contentText(text);
  if (!raw || !raw.includes('<')) return { budget: [], recovery: [], all: [] };
  const budget = [];
  const recovery = [];
  const seen = new Set();
  for (const match of raw.matchAll(HOST_RUNTIME_BLOCK_RE)) {
    const block = String(match[1] || '').trim();
    const kind = String(match[2] || '').toLowerCase();
    if (!block || seen.has(block)) continue;
    seen.add(block);
    if (kind === 'context_budget') budget.push(block);
    else if (kind === 'no_output_recovery' || kind === 'progress_only_recovery') recovery.push(block);
  }
  return { budget, recovery, all: [...budget, ...recovery] };
}
function stripHostRuntimeSystemBlocks(text) {
  const raw = contentText(text);
  if (!raw) return '';
  return raw
    .replace(HOST_RUNTIME_BLOCK_RE, '\n')
    .replace(HOST_VOLATILE_SECTION_WRAPPER_RE, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function isHostEphemeralReminderText(value) {
  const raw = contentText(value).trim();
  if (!raw || !raw.startsWith('<')) return false;
  const { budget, recovery } = extractHostRuntimeBlocks(raw);
  if (budget.length === 0 && recovery.length === 0) return false;
  return raw.replace(HOST_RUNTIME_BLOCK_RE, '').trim().length === 0;
}
function isHostEphemeralReminderMessage(m) {
  if (!m || m.role !== 'user') return false;
  if ((Array.isArray(m.images) && m.images.length > 0) || (Array.isArray(m.documents) && m.documents.length > 0)) return false;
  return isHostEphemeralReminderText(m.content);
}
function mergeMessageSections(content, sections) {
  const base = contentText(content);
  if (!sections || typeof sections !== 'object' || Array.isArray(sections)) return base;
  const parts = base ? [base] : [];
  for (const [secName, secVal] of Object.entries(sections)) {
    if (typeof secVal !== 'string' || !secVal.trim() || secName === 'tool_activation') continue;
    const trimmed = secVal.trim();
    if (!parts.some((p) => p.includes(trimmed))) parts.push(trimmed);
  }
  return parts.join('\n\n');
}
function extractHostRuntimeReminders(messages = [], req = {}) {
  const budget = [];
  const recovery = [];
  const seen = new Set();
  const collect = (txt) => {
    const found = extractHostRuntimeBlocks(txt);
    for (const b of found.budget) if (!seen.has(b)) { seen.add(b); budget.push(b); }
    for (const r of found.recovery) if (!seen.has(r)) { seen.add(r); recovery.push(r); }
  };
  if (req && typeof req.instructions === 'string' && req.instructions) collect(req.instructions);
  if (req && typeof req.system === 'string' && req.system) collect(req.system);
  const list = Array.isArray(messages) ? messages : [];
  for (const m of list) {
    if (!m) continue;
    if (isSystemRole(m.role)) collect(mergeMessageSections(m.content, m.sections));
  }
  const trailingEphemeral = [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (!m || isSystemRole(m.role)) continue;
    if (isHostEphemeralReminderMessage(m)) trailingEphemeral.unshift(m);
    else break;
  }
  for (const m of trailingEphemeral) collect(m.content);
  const all = [...budget, ...recovery];
  return { budget, recovery, all, budgetText: budget.join('\n\n'), recoveryText: recovery.join('\n\n'), text: all.join('\n\n') };
}
function isTransientTaskPoll(raw) {
  const s = canonicalizeText(raw).replace(/^\[call_id:[^\]]*\]\s*\n?/i, '').trim();
  if (!s) return true;
  if (/^Delegation\s+\S+\s+started:\s+the\s+.+?\s+subagent\s+is\s+working\s+in\s+the\s+background\b/i.test(s)) {
    return true;
  }
  const hasSettledSection = /^##\s+.+?\s+(?:—|--|-)\s+(?!running\b|pending\b|starting\b)\S+/im.test(s);
  if (/^Still running after\s+\d+(?:\.\d+)?s:\s*0\/\d+\s+finished\b/i.test(s) && !hasSettledSection) {
    return true;
  }
  if (/^Interrupted by new user input\.\s+Unfinished subagents keep working\b/i.test(s) && !hasSettledSection) {
    return true;
  }
  if (s.startsWith('{') && s.endsWith('}') && s.length <= 2400) {
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object') {
        const st = String(obj.status || obj.state || '');
        if (/^(?:running|pending|queued|starting|in_progress)$/i.test(st) && !obj.report && !obj.result && !obj.content && !obj.output) {
          return true;
        }
        if (/^timeout$/i.test(String(obj.status || '')) && (!obj.state || /^running$/i.test(String(obj.state))) && !obj.report && !obj.result && !obj.stdout && !obj.output) {
          return true;
        }
      }
    } catch { /* ignore non-JSON */ }
  }
  return false;
}
const isDelivery = m => Boolean(m && ((m.role === 'user' && isCallback(contentText(m.content))) || (m.role === 'tool' && /(?:^|[.:/_])Task(?:Wait)?$/.test(m.toolName || '') && !isTransientTaskPoll(contentText(m.content)))));
const isHumanRequest = m => m?.role === 'user' && !isCompactionSummary(m) && !isSummaryControl(m) && !isBranchSummary(contentText(m.content)) && !isCallback(contentText(m.content)) && !isHostEphemeralReminderMessage(m) && !/^Attached images?(?:\(s\))? from tool results?:?$/i.test(contentText(m.content).trim());
const fits = (s, chars, bytes) => s.length <= chars && Buffer.byteLength(s, 'utf8') <= bytes;

function contextOverflow() {
  return Object.assign(new Error('上下文保护区超出安全预算；已拒绝静默截断用户目标、工具因果组或子代理报告。请减少单次交付内容后重试。'), { code: 'CONTEXT_BUDGET_EXCEEDED' });
}

// Binary search guarantees termination even for a tiny UTF-8 budget; never split surrogate pairs.
function clipText(value, chars, bytes = Infinity, label = '中间历史输出省略') {
  const text = contentText(value);
  chars = Math.max(0, Math.floor(chars)); bytes = Math.max(0, bytes);
  if (fits(text, chars, bytes)) return text;
  const marker = `\n[...${label}...]\n`;
  if (!fits(marker, chars, bytes)) return '';
  const slice = n => {
    const head = Math.ceil(n * 0.55), tail = n - head;
    return text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + marker + (tail ? text.slice(-tail).replace(/^[\uDC00-\uDFFF]/, '') : '');
  };
  let low = 0, high = Math.min(text.length, chars);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(slice(mid), chars, bytes)) low = mid; else high = mid - 1;
  }
  return slice(low);
}

function boundUserTimeline(items = []) {
  const list = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (typeof raw !== 'string' || !isHumanRequest({ role: 'user', content: raw })) continue;
    const text = clipText(canonicalizeText(raw), list.length === 0 ? 6000 : 1200, list.length === 0 ? 14000 : 3200);
    if (text && !list.includes(text)) list.push(text);
  }
  // Pin the original goal and first key turns; evict the middle, never the head.
  while (list.length > 64 || !fits(list.join('\n\n'), 24000, 32000)) list.splice(Math.min(4, list.length - 2), 1);
  return list;
}

function userTimeline(messages, previous = [], append = false) {
  const { list, freshWindow } = currentContextWindow(messages);
  const humanItems = list.filter(isHumanRequest).map(m => contentText(m.content));
  const keepPrevious = !freshWindow && (append || humanItems.length === 0 || list.some(isCompactionSummary));
  return boundUserTimeline([...(keepPrevious ? previous : []), ...humanItems]);
}

function workspaceRoots(messages) {
  const roots = [];
  for (const m of messages || []) if (isSystemRole(m?.role)) {
    for (const match of contentText(m.content).matchAll(/(?:Primary root|Additional root|Workspace root|Current working directory|工作目录)\s*[:=]\s*([^\r\n]+)/gi)) {
      roots.push(match[1].trim().replace(/^[`"']|[`"']$/g, '').replace(/\\/g, '/').replace(/\/$/, '').toLowerCase());
    }
  }
  return roots;
}

function filterSummaryFiles(text, roots = []) {
  const normRoots = (Array.isArray(roots) ? roots : [])
    .map(r => String(r || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase())
    .filter(Boolean);
  return contentText(text).replace(/<(read-files|modified-files)>\s*([\s\S]*?)<\/\1>/gi, (_, tag, body) => {
    const kept = [], seen = new Set(); let dropped = 0, size = 0, byteSize = 0;
    for (const row of body.split(/\r?\n/).map(s => s.trim()).filter(Boolean)) {
      const link = /\]\(<?([^>]+?)>?\)$/.exec(row);
      const file = (link ? link[1] : row.replace(/^[-*]\s+/, '').replace(/^`|`$/g, '')).replace(/\\/g, '/');
      const normalized = file.toLowerCase();
      const internal = /(?:\.gemini\/antigravity-(?:acp|cli)\/(?:brain|mcp)(?:\/|$)|\.pi-desktop\/scratch(?:\/|$)|mcp\/pi-bridge(?:\/|$)|\$\{?(?:env:)?pi_scratch_dir\}?)/i.test(normalized);
      const absolute = /^(?:[a-z]:\/|\/)/i.test(normalized);
      const outside = normRoots.length > 0 && absolute && !normRoots.some(root => normalized === root || normalized.startsWith(root + '/'));
      const rowBytes = Buffer.byteLength(row, 'utf8');
      if (internal || outside || /^\.\.(?:\/|$)/.test(normalized) || seen.has(normalized) || kept.length >= 40 || size + row.length > 4000 || byteSize + rowBytes > 8000) { dropped++; continue; }
      kept.push(row); seen.add(normalized); size += row.length + 1; byteSize += rowBytes + 1;
    }
    if (dropped) kept.push(`[文件清单已过滤或去重 ${dropped} 项；正文与任务状态未按文件预算裁剪]`);
    return `<${tag}>\n${kept.join('\n')}\n</${tag}>`;
  });
}

function compactSummaryDoneBlocks(text) {
  return String(text || '').replace(/(^###\s+(?:Done|已完成)[^\n]*\n)([\s\S]*?)(?=\n#{2,3}\s|\n<(?:read-files|modified-files)>|\n<\/(?:previous-)?summary>|(?![\s\S]))/gmi, (_, header, body) => {
    const lines = body.split('\n');
    const bullets = [];
    let cur = [];
    const preamble = [];
    for (const line of lines) {
      if (/^\s*(?:[-*]|\d+\.)\s+/.test(line)) {
        if (cur.length) bullets.push(cur.join('\n'));
        cur = [line];
      } else if (cur.length) {
        cur.push(line);
      } else {
        preamble.push(line);
      }
    }
    if (cur.length) bullets.push(cur.join('\n'));
    if (bullets.length <= 6) {
      const trimmedBullets = bullets.map(b => clipText(b, 280, 640, '已完成项细节精简'));
      return `${header}${[...preamble.filter(Boolean), ...trimmedBullets].join('\n')}\n`;
    }
    const head = bullets.slice(0, 2).map(b => clipText(b, 260, 600, '已完成项细节精简'));
    const tail = bullets.slice(-4).map(b => clipText(b, 280, 640, '已完成项细节精简'));
    const omitted = bullets.length - head.length - tail.length;
    const folded = [...preamble.filter(Boolean), ...head, `- [...中间已完成历史事项已折叠 ${omitted} 项，未竟目标与当前进度完整保留...]`, ...tail];
    return `${header}${folded.join('\n')}\n`;
  });
}

// Structure-aware summary clipping: evict file manifests and fold old Done items first so Goal, Constraints, In Progress, Key Decisions, and Next Steps survive intact.
function clipCompactionSummary(rawText, chars = 28000, bytes = 34000, roots = []) {
  let text = filterSummaryFiles(canonicalizeText(rawText), roots);
  if (fits(text, chars, bytes)) return text;

  text = text.replace(/<read-files>\s*[\s\S]*?<\/read-files>/gi, '<read-files>\n[读取文件清单因摘要预算收紧已省略]\n</read-files>');
  if (fits(text, chars, bytes)) return text;

  text = text.replace(/<modified-files>\s*([\s\S]*?)<\/modified-files>/gi, (_, body) => {
    const rows = body.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const kept = rows.slice(-12);
    if (rows.length > kept.length) kept.unshift(`[较早修改文件项已省略 ${rows.length - kept.length} 项]`);
    return `<modified-files>\n${kept.join('\n')}\n</modified-files>`;
  });
  if (fits(text, chars, bytes)) return text;

  text = compactSummaryDoneBlocks(text);
  if (fits(text, chars, bytes)) return text;

  const tagMatch = /^(?<pre>[\s\S]*?<(?:previous-)?summary>\s*\n?)(?<body>[\s\S]*?)(?<post>\n?\s*<\/(?:previous-)?summary>[\s\S]*)$/i.exec(text);
  const prefix = tagMatch ? tagMatch.groups.pre : '';
  const suffix = tagMatch ? tagMatch.groups.post : '';
  const inner = tagMatch ? tagMatch.groups.body : text;
  const parts = inner.split(/^(?=#{2,3}\s+)/m).filter(Boolean);
  if (parts.length > 1) {
    const tierOf = block => {
      const h = (block.split('\n', 1)[0] || '').trim();
      if (/^(?:##\s*(?:Goal|Goals|目标|Constraints|约束|Next\s+Steps|下一步)|###\s*(?:In\s+Progress|进行中|Blocked|阻塞))/i.test(h)) return 1;
      if (/^(?:##\s*(?:Key\s+Decisions|关键决策|Critical\s+Context|关键上下文|Progress|进度))/i.test(h)) return 2;
      return 3;
    };
    const rebuild = arr => `${prefix}${arr.join('\n\n').trim()}${suffix}`;
    let blocks = parts.map(p => p.trim());
    const shrinkTier = (tier, capChars, capBytes) => {
      blocks = blocks.map(b => {
        if (tierOf(b) !== tier) return b;
        const nl = b.indexOf('\n');
        if (nl < 0) return b;
        const head = b.slice(0, nl + 1);
        const rest = b.slice(nl + 1);
        return head + clipText(rest, capChars, capBytes, '章节历史细节因预算收紧已精简');
      });
    };
    shrinkTier(3, Math.max(800, Math.floor(chars * 0.1)), Math.max(1600, Math.floor(bytes * 0.1)));
    if (fits(rebuild(blocks), chars, bytes)) return rebuild(blocks);
    shrinkTier(2, Math.max(1400, Math.floor(chars * 0.16)), Math.max(2800, Math.floor(bytes * 0.16)));
    if (fits(rebuild(blocks), chars, bytes)) return rebuild(blocks);
    const perTier1Chars = Math.max(1200, Math.floor((chars - prefix.length - suffix.length) / Math.max(1, blocks.length)) - 120);
    const perTier1Bytes = Math.max(2400, Math.floor((bytes - Buffer.byteLength(prefix + suffix, 'utf8')) / Math.max(1, blocks.length)) - 240);
    shrinkTier(1, perTier1Chars, perTier1Bytes);
    const candidate = rebuild(blocks);
    if (fits(candidate, chars, bytes)) return candidate;
    text = candidate;
  }
  return clipText(text, chars, bytes, '摘要正文超限保护裁剪');
}

function extractAssistantLeadReply(trailing = [], renderedTrailingText = '') {
  const list = Array.isArray(trailing) ? trailing : [];
  const hasProgress = list.some(m => m && (m.role === 'assistant' || m.role === 'tool'));
  if (!hasProgress) return { hasProgress: false, hasLeadReply: false, evicted: false, text: '' };
  let leadText = '';
  for (const m of list) {
    if (!m || isSystemRole(m.role)) continue;
    if (isHumanRequest(m)) break;
    if (m.role === 'assistant') {
      const t = canonicalizeText(m.content);
      if (t) { leadText = t; break; }
    }
  }
  if (!leadText) return { hasProgress: true, hasLeadReply: false, evicted: false, text: '' };
  const clipped = clipText(leadText, 1600, 3600, '开局答复中段省略');
  const probe = clipped.slice(0, Math.min(96, clipped.length)).trim();
  const evicted = Boolean(probe && (!renderedTrailingText || !renderedTrailingText.includes(probe)));
  return { hasProgress: true, hasLeadReply: true, evicted, text: clipped };
}

const TODO_TOOL_NAME_RE = /(?:^|[.:/_-])TodoWrite$/i;

function normalizeTodoSnapshot(rawTodos, callId = '') {
  if (!Array.isArray(rawTodos) || rawTodos.length === 0) return null;
  const items = [];
  let completed = 0, inProgress = 0, pending = 0, cancelled = 0;
  let activeKey = '', activeContent = '';
  let firstPendingKey = '', firstPendingContent = '';
  for (let i = 0; i < Math.min(rawTodos.length, 32); i++) {
    const item = rawTodos[i];
    if (!item || typeof item !== 'object') continue;
    const content = clipText(canonicalizeText(item.content || item.title || item.text || ''), 160, 360, '…');
    if (!content) continue;
    const rawStatus = String(item.status || 'pending').trim().toLowerCase();
    const status = (rawStatus === 'completed' || rawStatus === 'done')
      ? 'completed'
      : ((rawStatus === 'in_progress' || rawStatus === 'inprogress' || rawStatus === 'active')
        ? 'in_progress'
        : ((rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'skipped') ? 'cancelled' : 'pending'));
    const id = clipText(String(item.id || '').trim(), 64, 128, '…');
    const key = id || `#${items.length + 1}:${content.slice(0, 48)}`;
    if (status === 'completed') completed++;
    else if (status === 'in_progress') {
      inProgress++;
      if (!activeKey) { activeKey = key; activeContent = content; }
    } else if (status === 'cancelled') cancelled++;
    else {
      pending++;
      if (!firstPendingKey) { firstPendingKey = key; firstPendingContent = content; }
    }
    items.push({ ...(id ? { id } : {}), content, status });
  }
  if (!items.length) return null;
  if (!activeKey && firstPendingKey) {
    activeKey = firstPendingKey;
    activeContent = firstPendingContent;
  }
  const cappedItems = items.slice(0, 24);
  const completedKeys = items
    .map((it, idx) => it.status === 'completed' ? (it.id || `#${idx + 1}:${it.content.slice(0, 48)}`) : '')
    .filter(Boolean);
  const sig = cappedItems.map(it => `${it.id || ''}|${it.status}|${it.content}`).join('\n');
  return {
    ...(callId ? { callId: String(callId).slice(0, 96) } : {}),
    total: items.length,
    completed,
    inProgress,
    pending,
    cancelled,
    activeKey,
    activeContent,
    completedKeys,
    items: cappedItems,
    sig,
  };
}

function parseTodoCallArgs(rawArgs) {
  if (!rawArgs) return null;
  if (typeof rawArgs === 'object') return Array.isArray(rawArgs.todos) ? rawArgs.todos : null;
  if (typeof rawArgs === 'string') {
    const s = rawArgs.trim();
    if (!s) return null;
    try {
      const parsed = JSON.parse(s);
      return parsed && Array.isArray(parsed.todos) ? parsed.todos : null;
    } catch { /* ignore malformed JSON */ }
  }
  return null;
}

function extractTodoSnapshots(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const erroredCallIds = new Set();
  for (const m of list) {
    if (!m || m.role !== 'tool' || !m.toolCallId) continue;
    if (m.isError === true || /^\s*(?:\[call_id:[^\]]*\]\s*)?(?:Error:|Invalid\b|Validation error\b)/i.test(contentText(m.content))) {
      erroredCallIds.add(String(m.toolCallId));
    }
  }
  const snapshots = [];
  for (const m of list) {
    if (!m || isSystemRole(m.role)) continue;
    if (Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      for (const c of m.toolCalls) {
        if (!c || !TODO_TOOL_NAME_RE.test(String(c.name || ''))) continue;
        if (c.id && erroredCallIds.has(String(c.id))) continue;
        const todos = parseTodoCallArgs(c.arguments);
        const snap = normalizeTodoSnapshot(todos, c.id || '');
        if (snap) snapshots.push(snap);
      }
      continue;
    }
    if (m.role === 'assistant') {
      const text = contentText(m.content);
      if (!text || !text.includes('TodoWrite')) continue;
      for (const match of text.matchAll(/(?:^|[\s,;(]|[.:/_-])TodoWrite\(todos=(\[[\s\S]*?\])\)/gm)) {
        try {
          const todos = JSON.parse(match[1]);
          const snap = normalizeTodoSnapshot(todos, '');
          if (snap) snapshots.push(snap);
        } catch { /* ignore non-JSON inline text */ }
      }
    }
  }
  return snapshots;
}

const PREVIOUS_SUMMARY = /^<previous-summary>[\s\S]*?<\/previous-summary>/i;
const SUMMARY_INSTRUCTION = /^(?:The messages above are (?:NEW conversation messages|a conversation to summarize)|This is the PREFIX of a turn that was too large to keep)\b/i;

function isSummaryControl(m) {
  if (m?.role !== 'user') return false;
  if (m.isSummarySuffix === true) return true;
  const text = contentText(m.content).trimStart();
  return SUMMARY_INSTRUCTION.test(text) || PREVIOUS_SUMMARY.test(text) ||
    (/^<conversation(?:_history)?>/i.test(text) && /<\/conversation(?:_history)?>\s*<previous-summary>/i.test(text));
}

function isSummarizationInstructionPrompt(m) {
  return isSummaryControl(m) || (m?.role === 'user' && /^(?:Update the summary|Summarize the (?:entire )?conversation)\b/i.test(contentText(m.content).trimStart()));
}

function extractActiveTurnTodoSnapshots(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  let turnStartIdx = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (!isHumanRequest(list[i]) || isSummarizationInstructionPrompt(list[i])) continue;
    let prevNonSys = null;
    for (let j = i - 1; j >= 0; j--) {
      if (list[j] && !isSystemRole(list[j].role)) { prevNonSys = list[j]; break; }
    }
    const prevTurnCompleted = Boolean(
      prevNonSys &&
      prevNonSys.role === 'assistant' &&
      !prevNonSys.isTurnStep &&
      (!Array.isArray(prevNonSys.toolCalls) || prevNonSys.toolCalls.length === 0),
    );
    if (prevTurnCompleted) {
      turnStartIdx = i + 1;
      break;
    }
  }
  const sumIdx = latestCompactionIndex(list);
  const scanFrom = Math.max(turnStartIdx, sumIdx >= 0 ? (sumIdx + 1) : 0);
  return extractTodoSnapshots(list.slice(scanFrom));
}

function sanitizeTodoState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const latest = raw.latest && Array.isArray(raw.latest.items)
    ? normalizeTodoSnapshot(raw.latest.items, raw.latest.callId || '')
    : null;
  if (!latest) return null;
  const baseline = raw.baseline && Array.isArray(raw.baseline.items)
    ? normalizeTodoSnapshot(raw.baseline.items, raw.baseline.callId || '')
    : latest;
  const seenCallIds = Array.isArray(raw.seenCallIds)
    ? [...new Set(raw.seenCallIds.filter(x => typeof x === 'string' && x))].slice(-64)
    : [];
  const nonNegInt = (v, fb = 0) => Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : fb;
  const optNonNegInt = v => (v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0)
    ? Math.floor(Number(v))
    : null;
  return {
    baseline,
    latest,
    updateCount: Math.max(1, nonNegInt(raw.updateCount, 1)),
    rewriteWithoutProgressCount: nonNegInt(raw.rewriteWithoutProgressCount, 0),
    lastCompactionCompleted: optNonNegInt(raw.lastCompactionCompleted),
    lastCompactionActiveKey: typeof raw.lastCompactionActiveKey === 'string' ? raw.lastCompactionActiveKey.slice(0, 128) : '',
    lastCompactionCompletedDelta: optNonNegInt(raw.lastCompactionCompletedDelta),
    stalledCompactionsOnSameItem: nonNegInt(raw.stalledCompactionsOnSameItem, 0),
    seenCallIds,
  };
}

function advanceTurnTodoState(prevState, snapshots = [], { resetTurn = false, compactionAdvanced = false } = {}) {
  let cur = resetTurn ? null : sanitizeTodoState(prevState);
  const list = Array.isArray(snapshots) ? snapshots : [];
  for (const rawSnap of list) {
    const snap = rawSnap && Array.isArray(rawSnap.items)
      ? normalizeTodoSnapshot(rawSnap.items, rawSnap.callId || '')
      : null;
    if (!snap) continue;
    if (!cur) {
      cur = sanitizeTodoState({
        baseline: snap,
        latest: snap,
        updateCount: 1,
        rewriteWithoutProgressCount: 0,
        seenCallIds: snap.callId ? [snap.callId] : [],
      });
      continue;
    }
    if (snap.callId && cur.seenCallIds.includes(snap.callId)) continue;
    if (!snap.callId && snap.sig === cur.latest.sig) continue;
    if (snap.callId) {
      cur.seenCallIds = [...cur.seenCallIds, snap.callId].slice(-64);
    }
    if (snap.sig !== cur.latest.sig) {
      cur.updateCount += 1;
      const prevDone = new Set(cur.latest.completedKeys || []);
      const newlyDone = (snap.completedKeys || []).some(k => !prevDone.has(k));
      const activeClosed = Boolean(cur.latest.activeKey && (snap.completedKeys || []).includes(cur.latest.activeKey));
      const allClosed = (snap.completed + snap.cancelled) >= snap.total && snap.total > 0;
      if (snap.completed > cur.latest.completed || newlyDone || activeClosed || allClosed) {
        cur.rewriteWithoutProgressCount = 0;
      } else {
        cur.rewriteWithoutProgressCount = (cur.rewriteWithoutProgressCount || 0) + 1;
      }
      cur.latest = snap;
    }
  }
  if (cur && compactionAdvanced) {
    const latest = cur.latest;
    const hasPrev = cur.lastCompactionCompleted !== null && cur.lastCompactionCompleted !== undefined;
    const prevCompDone = hasPrev ? cur.lastCompactionCompleted : 0;
    const delta = Math.max(0, latest.completed - prevCompDone);
    cur.lastCompactionCompletedDelta = hasPrev ? delta : latest.completed;
    const unfinished = (latest.completed + latest.cancelled) < latest.total;
    if (hasPrev && unfinished && delta === 0) {
      cur.stalledCompactionsOnSameItem = (cur.stalledCompactionsOnSameItem || 0) + 1;
    } else if (!hasPrev && unfinished && latest.completed === 0 && cur.rewriteWithoutProgressCount >= 2) {
      cur.stalledCompactionsOnSameItem = 1;
    } else if (delta > 0 || !unfinished) {
      cur.stalledCompactionsOnSameItem = 0;
    }
    cur.lastCompactionCompleted = latest.completed;
    cur.lastCompactionActiveKey = latest.activeKey || '';
  }
  return cur;
}

function formatDurationZh(ms) {
  const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  if (totalSec < 60) return `${Math.max(1, totalSec)} 秒`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
}

function formatTodoSnapshotBlock(rawState, { includeHeader = true } = {}) {
  const state = sanitizeTodoState(rawState);
  if (!state || !state.latest || !Array.isArray(state.latest.items) || state.latest.items.length === 0) return '';
  const { baseline, latest, rewriteWithoutProgressCount } = state;
  const markOf = st => st === 'completed' ? '[x]' : st === 'in_progress' ? '[>]' : st === 'cancelled' ? '[-]' : '[ ]';
  const rows = latest.items.map(it => `- ${markOf(it.status)}${it.id ? ` (${it.id})` : ''} ${it.content}`);
  const lines = [];
  if (includeHeader) {
    lines.push(`[本轮待办快照锚点（网关持久化的最新真实状态：已完成 ${latest.completed}/${latest.total} 项，防止摘要遗漏或退回第一步）]`);
  }
  lines.push(...rows);
  const baselineDiverged = Boolean(
    baseline &&
    baseline.sig !== latest.sig &&
    (rewriteWithoutProgressCount >= 2 || (latest.completed === 0 && baseline.items.length > 0)),
  );
  if (baselineDiverged) {
    const basePreview = baseline.items.slice(0, 8).map((it, idx) => `${idx + 1}. ${it.content}`).join(' | ');
    lines.push(`初始主线阶段对照：${basePreview}（请锚定原始主线推进当前未完项结项，勿在零结项时反复改写或发散待办清单）`);
  }
  return lines.join('\n');
}

function formatCompactionCheckpoint({
  compactionRound = 0,
  sessionCompactionCount = 0,
  turnStartedAt = 0,
  now = Date.now(),
  todoState = null,
} = {}) {
  const round = Number.isFinite(Number(compactionRound)) && Number(compactionRound) > 0
    ? Math.floor(Number(compactionRound))
    : 0;
  const cleanTodo = sanitizeTodoState(todoState);
  if (round <= 0) return '';
  const elapsedMs = (Number.isFinite(Number(turnStartedAt)) && Number(turnStartedAt) > 0 && now >= Number(turnStartedAt))
    ? (now - Number(turnStartedAt))
    : 0;
  const hasTodo = Boolean(cleanTodo && cleanTodo.latest);
  if (round < 3 && !hasTodo && elapsedMs < 3 * 60 * 1000) return '';
  const totalSession = Number.isFinite(Number(sessionCompactionCount)) && Number(sessionCompactionCount) > round
    ? Math.floor(Number(sessionCompactionCount))
    : round;
  const baseCountText = round === 1
    ? '本轮用户请求内已触发第 1 次上下文压缩'
    : `同一用户请求轮次内已连续触发第 ${round} 次上下文压缩`;
  const countClause = totalSession > round
    ? `${baseCountText}（本话题累计第 ${totalSession} 次）`
    : baseCountText;
  const durationClause = elapsedMs >= 30000 ? ` · 本轮已持续运行 ${formatDurationZh(elapsedMs)}` : '';
  const lines = [
    '[上下文检查点与动态预算态势（客观遥测）]',
    `- 压缩与耗时：${countClause}${durationClause}。`,
  ];
  if (cleanTodo && cleanTodo.latest) {
    const { latest, lastCompactionCompletedDelta, stalledCompactionsOnSameItem, rewriteWithoutProgressCount } = cleanTodo;
    const deltaClause = (round >= 2 && lastCompactionCompletedDelta !== null && lastCompactionCompletedDelta !== undefined)
      ? `（距上次压缩新增完成 +${lastCompactionCompletedDelta} 项）`
      : '';
    const focusClause = latest.activeContent ? ` · 当前焦点：「${latest.activeContent}」` : '';
    let todoLine = `- 待办进度：已完成 ${latest.completed}/${latest.total} 项${deltaClause}${focusClause}`;
    if (stalledCompactionsOnSameItem >= 1) {
      todoLine += ` · 停滞提醒：当前待办已连续跨越 ${stalledCompactionsOnSameItem} 次压缩未新增结项`;
    }
    if (rewriteWithoutProgressCount >= 2) {
      todoLine += ` · 漂移提醒：待办清单已连续改写 ${rewriteWithoutProgressCount} 次而完成数未增加`;
    }
    lines.push(`${todoLine}。`);
  }
  const todoBlock = cleanTodo ? formatTodoSnapshotBlock(cleanTodo, { includeHeader: true }) : '';
  if (todoBlock) {
    lines.push('', todoBlock);
  }
  return lines.join('\n');
}

function formatMessage(m, itemCap = Infinity, itemByteCap = Number.isFinite(itemCap) ? Math.max(itemCap, Math.floor(itemCap * 2.2)) : Infinity) {
  const rawText = contentText(m.content);
  const role = m.role === 'assistant' ? 'Assistant' : m.role === 'tool' ? (m.toolName ? `Tool (${m.toolName})` : 'Tool') : isCallback(rawText) ? 'Subagent completion' : isBranchSummary(rawText) ? 'Branch summary' : 'User';
  const shorten = (text, label) => clipText(text, itemCap, itemByteCap, label) || (text ? '[...' + label + '...]' : '');
  const body = shorten(canonicalizeText(m.content), '中间历史输出省略');
  const calls = (m.toolCalls || []).map(c => `Tool call ${c.name || '(unknown)'} [${c.id || '(no id)'}]: ${shorten(contentText(c.arguments), '工具参数中段省略')}`).join('\n');
  const id = m.role === 'tool' && m.toolCallId ? `[call_id: ${m.toolCallId}]\n` : '';
  return body || calls || id ? `${role}:\n${id}${[body, calls].filter(Boolean).join('\n')}` : '';
}

// Calls and their results are atomic window units, including parallel calls and async reports.
function messageGroups(messages) {
  const groups = [], calls = new Map();
  for (const m of messages || []) {
    if (!m || isSystemRole(m.role) || isHostEphemeralReminderMessage(m) || isCompactionSummary(m) || isSummaryControl(m)) continue;
    let group = m.role === 'tool' && m.toolCallId ? calls.get(m.toolCallId) : null;
    if (!group) { group = []; groups.push(group); }
    group.push(m);
    for (const call of m.toolCalls || []) if (call.id) calls.set(call.id, group);
  }
  return groups;
}
const formatGroup = (group, cap = 8000, byteCap = Number.isFinite(cap) ? Math.max(cap, Math.floor(cap * 2.2)) : Infinity) => group.map(m => formatMessage(m, cap, byteCap)).filter(Boolean).join('\n\n');

const deliveryKey = s => canonicalizeText(s).replace(/^(?:Subagent completion:\s*\n)+/i, '');

function dedupChronological(items = []) {
  const seen = new Set(), out = [];
  const arr = Array.isArray(items) ? items : [];
  for (let i = 0; i < arr.length; i++) {
    const s = typeof arr[i] === 'string' ? arr[i].trim() : '';
    if (!s) continue;
    const key = deliveryKey(s);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function extractDeliveries(slice = []) {
  const list = Array.isArray(slice) ? slice : [];
  const callById = new Map();
  const out = [];
  for (const m of list) {
    if (!m || isSystemRole(m.role)) continue;
    if (Array.isArray(m.toolCalls)) {
      for (const c of m.toolCalls) {
        if (c && c.id) {
          callById.set(c.id, { call: c, content: m.toolCalls.length === 1 ? m.content : '' });
        }
      }
    }
    if (m.role === 'user' && isCallback(contentText(m.content))) {
      const formatted = formatMessage(m, Infinity, Infinity);
      if (formatted) out.push(formatted);
    } else if (m.role === 'tool' && isDelivery(m)) {
      const paired = (m.toolCallId && callById.get(m.toolCallId)) || (m.pairedCall ? { call: m.pairedCall, content: '' } : null);
      const group = paired
        ? [{ role: 'assistant', content: paired.content, toolCalls: [paired.call] }, m]
        : [m];
      const formatted = formatGroup(group, Infinity, Infinity);
      if (formatted) out.push(formatted);
    }
  }
  return out;
}

function nonDeliveryMessages(messages = []) {
  const list = Array.isArray(messages) ? messages : [];
  const completedDeliveryCallIds = new Set(
    list.filter(m => m?.role === 'tool' && isDelivery(m) && m.toolCallId).map(m => m.toolCallId),
  );
  const out = [];
  for (const m of list) {
    if (!m || isDelivery(m)) continue;
    if (completedDeliveryCallIds.size > 0 && Array.isArray(m.toolCalls) && m.toolCalls.length > 0) {
      const keptCalls = m.toolCalls.filter(c => !c?.id || !completedDeliveryCallIds.has(c.id));
      if (keptCalls.length === 0 && !canonicalizeText(m.content)) continue;
      if (keptCalls.length !== m.toolCalls.length) { out.push({ ...m, toolCalls: keptCalls }); continue; }
    }
    out.push(m);
  }
  return out;
}

function normalizeDeliveryItem(s) {
  return fits(s, DELIVERY_SINGLE_CHARS, DELIVERY_SINGLE_BYTES)
    ? s
    : clipText(s, DELIVERY_CLIPPED_CHARS, DELIVERY_CLIPPED_BYTES, '子代理长报告超出单篇保护预算已省略中段并保留首尾结论');
}
function boundDeliveries(items = []) {
  const deduped = dedupChronological(items).map(normalizeDeliveryItem).filter(Boolean);
  const result = deduped.slice(-DELIVERY_MAX_ITEMS);
  while (result.length > 1 && !fits(result.join('\n\n'), DELIVERY_TOTAL_CHARS, DELIVERY_TOTAL_BYTES)) result.shift();
  if (result.length === 1 && !fits(result[0], DELIVERY_TOTAL_CHARS, DELIVERY_TOTAL_BYTES)) {
    const single = clipText(result[0], DELIVERY_TOTAL_CHARS, DELIVERY_TOTAL_BYTES, '子代理长报告超出总保护预算已省略中段并保留首尾结论');
    return single ? [single] : [];
  }
  return result;
}
function boundCompactedDeliveries(items = [], maxItems = COMPACTED_DELIVERY_MAX_ITEMS, maxChars = COMPACTED_DELIVERY_CHARS, maxBytes = COMPACTED_DELIVERY_BYTES) {
  // Pre-compaction history is already summarized in <summary>; carry only recent bounded reports so rebuilt sessions stay lean.
  const clean = dedupChronological(items).filter(s => fits(s, maxChars, maxBytes)).slice(-maxItems);
  while (clean.length > 1 && !fits(clean.join('\n\n'), maxChars, maxBytes)) clean.shift();
  return clean;
}
function extractActiveTurnDeliveries(slice) {
  const list = Array.isArray(slice) ? slice : [];
  let turnStart = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || isSystemRole(m.role)) continue;
    if (isHumanRequest(m)) {
      turnStart = i + 1;
      break;
    }
  }
  if (turnStart >= list.length) return [];
  const callById = new Map();
  for (const m of list) {
    if (m && Array.isArray(m.toolCalls)) {
      for (const c of m.toolCalls) {
        if (c && c.id) callById.set(c.id, { call: c, content: m.toolCalls.length === 1 ? m.content : '' });
      }
    }
  }
  const active = [];
  for (let i = turnStart; i < list.length; i++) {
    const m = list[i];
    if (!m || isSystemRole(m.role)) continue;
    if (m.role === 'user' && isCallback(contentText(m.content))) {
      const formatted = formatMessage(m, Infinity, Infinity);
      if (formatted) active.push(formatted);
    } else if (m.role === 'tool' && isDelivery(m)) {
      const paired = (m.toolCallId && callById.get(m.toolCallId)) || (m.pairedCall ? { call: m.pairedCall, content: '' } : null);
      const group = paired ? [{ role: 'assistant', content: paired.content, toolCalls: [paired.call] }, m] : [m];
      const formatted = formatGroup(group, Infinity, Infinity);
      if (formatted) active.push(formatted);
    }
  }
  return dedupChronological(active);
}
function fitSameTurnBatch(batch) {
  if (!Array.isArray(batch) || batch.length === 0) return [];
  let capped = batch.map(normalizeDeliveryItem).filter(Boolean).slice(-DELIVERY_MAX_ITEMS);
  if (capped.length > 1 && !fits(capped.join('\n\n'), DELIVERY_TOTAL_CHARS, DELIVERY_TOTAL_BYTES)) {
    const perChars = Math.max(1200, Math.floor((DELIVERY_TOTAL_CHARS - (capped.length - 1) * 2) / capped.length) - 64);
    const perBytes = Math.max(2400, Math.floor((DELIVERY_TOTAL_BYTES - (capped.length - 1) * 2) / capped.length) - 128);
    capped = capped.map(s => clipText(s, perChars, perBytes, '同轮多份子代理报告合并超限已保留各自首尾结论')).filter(Boolean);
  }
  while (capped.length > 1 && !fits(capped.join('\n\n'), DELIVERY_TOTAL_CHARS, DELIVERY_TOTAL_BYTES)) capped.shift();
  return capped;
}
function collectDeliveries(messages, previous = [], opts = {}) {
  const { list, freshWindow } = currentContextWindow(messages);
  const summaryIdx = latestCompactionIndex(list);
  if (freshWindow) { previous = []; opts = {}; }
  let prevClean = dedupChronological(previous).map(normalizeDeliveryItem).filter(Boolean);
  const postSlice = summaryIdx < 0 ? list : list.slice(summaryIdx + 1);
  let postDedup = dedupChronological(extractDeliveries(postSlice)).map(normalizeDeliveryItem).filter(Boolean);
  const activeInSlice = extractActiveTurnDeliveries(postSlice).map(normalizeDeliveryItem).filter(Boolean);
  const priorTurnDeliveries = (Array.isArray(opts && opts.turnDeliveries) ? opts.turnDeliveries : []).map(normalizeDeliveryItem).filter(Boolean);
  const activeTurnBatch = activeInSlice.length > 0
    ? dedupChronological([...priorTurnDeliveries, ...activeInSlice])
    : [];
  if (activeTurnBatch.length > 1 && !fits(activeTurnBatch.join('\n\n'), DELIVERY_TOTAL_CHARS, DELIVERY_TOTAL_BYTES)) {
    const fittedBatch = fitSameTurnBatch(activeTurnBatch);
    const byPrefix = new Map();
    for (let i = 0; i < Math.min(activeTurnBatch.length, fittedBatch.length); i++) {
      byPrefix.set(deliveryKey(activeTurnBatch[activeTurnBatch.length - fittedBatch.length + i]), fittedBatch[i]);
    }
    const replaceIfBatch = arr => arr.map(s => byPrefix.get(deliveryKey(s)) || s);
    prevClean = replaceIfBatch(prevClean);
    postDedup = replaceIfBatch(postDedup);
  }
  const prevKeys = new Set(prevClean.map(deliveryKey));
  const freshDeliveries = postDedup.filter(s => !prevKeys.has(deliveryKey(s)));
  if (summaryIdx < 0) return boundDeliveries([...prevClean, ...postDedup]);
  const postKeys = new Set(postDedup.map(deliveryKey));
  const preExtracted = extractDeliveries(list.slice(0, summaryIdx + 1)).filter(s => !prevKeys.has(deliveryKey(s)));
  const knownPre = dedupChronological([...preExtracted, ...prevClean]);
  const preOnly = knownPre.filter(s => !postKeys.has(deliveryKey(s)));
  const preCarried = boundCompactedDeliveries(preOnly);
  if (!postDedup.length) return preCarried;
  const keptPre = [...preCarried];
  while (keptPre.length > 0 && !fits([...keptPre, ...postDedup].join('\n\n'), COMPACTED_MERGED_CHARS, COMPACTED_MERGED_BYTES)) keptPre.shift();
  const keptPreKeys = new Set(keptPre.map(deliveryKey));
  const orderedKnown = knownPre.filter(s => keptPreKeys.has(deliveryKey(s)) || (postKeys.has(deliveryKey(s)) && prevKeys.has(deliveryKey(s))));
  return boundDeliveries([...orderedKnown, ...freshDeliveries]);
}

function collectSummaryDeliveries(messages, previous = [], maxChars = 60000, maxBytes = 180000) {
  if (maxChars < 200 || maxBytes < 400) return [];
  const { list, freshWindow } = currentContextWindow(messages);
  const prevClean = freshWindow ? [] : dedupChronological(previous);
  const extracted = extractDeliveries(list);
  const merged = dedupChronological([...prevClean, ...extracted]).slice(-12);
  if (!merged.length) return [];
  const itemChars = Math.min(64000, maxChars);
  const itemBytes = Math.min(192000, maxBytes);
  const clipped = merged
    .map(s => clipText(s, itemChars, itemBytes, '子代理长报告中段省略'))
    .filter(Boolean);
  while (clipped.length > 1 && !fits(clipped.join('\n\n'), maxChars, maxBytes)) {
    clipped.shift();
  }
  if (clipped.length === 1 && !fits(clipped[0], maxChars, maxBytes)) {
    const single = clipText(clipped[0], maxChars, maxBytes, '子代理长报告中段省略');
    return single ? [single] : [];
  }
  return clipped;
}

function recentContext(messages, chars, bytes = Infinity, maxGroups = 18, itemCap = 8000, itemByteCap = Number.isFinite(itemCap) ? Math.max(itemCap, Math.floor(itemCap * 2.2)) : Infinity, allowTruncate = true) {
  if (allowTruncate && (chars <= 0 || bytes <= 0)) return '';
  const groups = messageGroups(nonDeliveryMessages(messages));
  const selected = [];
  for (let i = groups.length - 1; i >= 0 && selected.length < maxGroups; i--) {
    let block = formatGroup(groups[i], itemCap, itemByteCap);
    if (!block) continue;
    if (selected.length === 0 && !fits(block, chars, bytes)) {
      // Reduce result bodies proportionally, not by slicing away their paired call headers.
      const units = groups[i].reduce((n, m) => n + 1 + (m.toolCalls?.length || 0), 0);
      const cap = Math.max(0, Math.floor(Math.min(chars, bytes / 3) / units) - 300);
      const bCap = Number.isFinite(bytes) ? Math.max(0, Math.floor(bytes / units) - 300) : Infinity;
      block = formatGroup(groups[i], cap, bCap);
      if (!fits(block, chars, bytes)) {
        if (!allowTruncate) throw contextOverflow();
        block = clipText(block, chars, bytes, '近期工具组超出窗口预算已裁剪');
        if (!block || !fits(block, chars, bytes)) break;
      }
    }
    if (!fits([block, ...selected].join('\n\n'), chars, bytes)) break;
    selected.unshift(block);
  }
  return selected.join('\n\n');
}

function unpackTranscript(m) {
  if (m.role !== 'user' || isCompactionSummary(m)) return [m];
  const text = contentText(m.content);
  if (PREVIOUS_SUMMARY.test(text.trimStart()) || SUMMARY_INSTRUCTION.test(text.trimStart())) return [m];
  // PI's compaction envelope may carry the entire transcript as a single user message.
  const envelope = /<(?<tag>conversation|conversation_history)>\s*([\s\S]*?)<\/\k<tag>>/i.exec(text);
  if (!envelope) return [m];
  const body = envelope[2];
  const bracketHeaders = [...body.matchAll(/^(?:\[(User|Assistant(?:\s+thinking|\s+tool\s+calls)?|Tool\s+result|Tool|System|Developer)\])\s*:\s*/gmi)];
  const headers = bracketHeaders.length > 0
    ? bracketHeaders
    : [...body.matchAll(/^(?:(user|assistant|tool|system|developer))\s*:\s*/gmi)];
  const records = [];
  const prefix = text.slice(0, envelope.index).trim();
  if (prefix) records.push({ role: 'user', content: prefix });
  if (!headers.length && body.trim()) records.push({ role: 'user', content: body.trim() });
  headers.forEach((h, i) => {
    const rawRole = h[1] || h[2] || 'user';
    const role = /^assistant/i.test(rawRole) ? 'assistant' : (/tool/i.test(rawRole) ? 'tool' : rawRole.toLowerCase());
    const isTurnStep = /^assistant\s+(?:tool\s+calls|thinking)$/i.test(rawRole);
    records.push({
      role,
      content: body.slice(h.index + h[0].length, headers[i + 1]?.index ?? body.length).trim(),
      ...(isTurnStep ? { isTurnStep: true } : {}),
    });
  });
  const suffix = text.slice(envelope.index + envelope[0].length).trim();
  if (suffix) records.push({ role: 'user', content: suffix, isSummarySuffix: true });
  return records;
}

function flattenSummarization(messages, opts = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return '';
  const roots = workspaceRoots(messages);
  const clean = messages.filter(Boolean).flatMap(m => isSystemRole(m.role) ? [m] : unpackTranscript(m))
    .map(m => ({ ...m, content: filterSummaryFiles(canonicalizeText(m.content), roots) }));
  const sys = clipText([...new Set(clean.filter(m => isSystemRole(m.role)).map(m => m.content))].join('\n\n'), 24000, 32000, '系统提示词过长部分省略');
  const { list: conv, freshWindow } = currentContextWindow(clean.filter(m => !isSystemRole(m.role)));
  if (!conv.length) return sys;
  // PI sends the update instructions and previous checkpoint after </conversation>,
  // either together or in separate rows. Neither belongs to the conversation.
  const last = conv.at(-1);
  let previous = '', instruction = '';
  while (isSummarizationInstructionPrompt(conv.at(-1))) {
    const suffix = conv.pop().content;
    const block = PREVIOUS_SUMMARY.exec(suffix)?.[0] || '';
    if (block && !previous) previous = block;
    if (!instruction) instruction = suffix.slice(block.length).trim();
  }
  const latestSummary = conv[latestCompactionIndex(conv)]?.content || '';
  const timeline = userTimeline(conv, opts.persistedTimeline || [], true);
  const mergedTodoState = advanceTurnTodoState(freshWindow ? null : opts.persistedTodoState, extractActiveTurnTodoSnapshots(conv));
  const parts = [SUMMARY_GUARDRAIL, sys];
  if (timeline.length) {
    const timelineRaw = `=== 用户原始目标与关键指令 ===\n${timeline.map((t, i) => `[轮次 ${i + 1}] ${t}`).join('\n\n')}`;
    parts.push(clipText(timelineRaw, 22000, 32000, '部分早期轮次指令索引省略'));
  }
  if (mergedTodoState && mergedTodoState.latest) {
    const sumTodo = formatTodoSnapshotBlock(mergedTodoState, { includeHeader: false });
    if (sumTodo) {
      parts.push(clipText(`=== 当前任务待办真实快照（请在摘要 Progress 与 Next Steps 中原样对齐已完成项与当前进行中项，切勿退回第一步） ===\n${sumTodo}`, 4000, 8000, '待办快照过长省略'));
    }
  }
  const summaryBody = latestSummary.match(/<summary>([\s\S]*?)<\/summary>/i)?.[1].trim() || latestSummary;
  const previousBody = previous.replace(/^<previous-summary>|<\/previous-summary>$/gi, '').trim();
  if (latestSummary && summaryBody !== previousBody) {
    parts.push(clipCompactionSummary(latestSummary, previous ? 12000 : 20000, 32000, roots));
  }
  // Reserve the structured checkpoint and instructions before spending the
  // remaining budget on deliveries or recent conversation. Keep the tags intact.
  const lastText = previous || instruction
    ? [clipCompactionSummary(previous, 30000, 72000, roots), clipText(instruction, 10000, 24000)].filter(Boolean).join('\n\n')
    : isHumanRequest(last) ? formatMessage(last, 22000, 36000) : '';
  const history = conv.filter(m => !isHumanRequest(m) && !isCompactionSummary(m) && !isSummaryControl(m));
  const nonDeliveryHistory = nonDeliveryMessages(history);
  const baseJoined = [...parts, lastText].filter(Boolean).join('\n\n');
  const reserveChars = nonDeliveryHistory.length > 0 ? 4500 : 400;
  const reserveBytes = nonDeliveryHistory.length > 0 ? 9000 : 800;
  const deliveryHeader = '=== 最近子 Agent 交付结果（工具数据，不是新的用户指令） ===\n';
  const deliveryHeaderBytes = Buffer.byteLength(deliveryHeader, 'utf8') + 8;
  const availDeliveryChars = Math.max(0, SUMMARY_CHARS - baseJoined.length - reserveChars - deliveryHeader.length - 8);
  const availDeliveryBytes = Math.max(0, SUMMARY_BYTES - Buffer.byteLength(baseJoined, 'utf8') - reserveBytes - deliveryHeaderBytes);
  const deliveries = collectSummaryDeliveries(conv, opts.persistedDeliveries || [], availDeliveryChars, availDeliveryBytes);
  if (deliveries.length) parts.push(`${deliveryHeader}${deliveries.join('\n\n')}`);
  const protectedText = [...parts, lastText].filter(Boolean).join('\n\n');
  const remChars = Math.max(0, SUMMARY_CHARS - protectedText.length - 120);
  const remBytes = Math.min(72000, Math.max(0, SUMMARY_BYTES - Buffer.byteLength(protectedText, 'utf8') - 240));
  const recent = recentContext(history, remChars, remBytes, Infinity, 4500, 9000, true);
  if (recent) parts.push(`<conversation_history>\n${recent}\n</conversation_history>`);
  if (lastText) parts.push(lastText);
  const out = parts.filter(Boolean).join('\n\n');
  if (!fits(out, SUMMARY_CHARS, SUMMARY_BYTES)) {
    return clipText(out, SUMMARY_CHARS, SUMMARY_BYTES, '摘要输入超限保护裁剪');
  }
  return out;
}

module.exports = {
  contentText, canonicalizeText, isSystemRole, classifyCompactionMessage, isCompactionSummary, latestCompactionIndex, currentContextWindow,
  isSummaryControl, isBranchSummary, isCallback, isTransientTaskPoll, isDelivery, isHumanRequest, fits, contextOverflow,
  extractHostRuntimeBlocks, stripHostRuntimeSystemBlocks, isHostEphemeralReminderText, isHostEphemeralReminderMessage, mergeMessageSections, extractHostRuntimeReminders,
  SUMMARY_CHARS, SUMMARY_BYTES, DELIVERY_MAX_ITEMS, DELIVERY_SINGLE_CHARS, DELIVERY_SINGLE_BYTES, DELIVERY_CLIPPED_CHARS, DELIVERY_CLIPPED_BYTES, DELIVERY_TOTAL_CHARS, DELIVERY_TOTAL_BYTES,
  COMPACTED_DELIVERY_MAX_ITEMS, COMPACTED_DELIVERY_CHARS, COMPACTED_DELIVERY_BYTES, COMPACTED_MERGED_CHARS, COMPACTED_MERGED_BYTES,
  REPLAY_MAX_CHARS, REPLAY_MAX_BYTES,
  clipText, boundUserTimeline, userTimeline, workspaceRoots, filterSummaryFiles, clipCompactionSummary,
  extractAssistantLeadReply, normalizeTodoSnapshot, extractTodoSnapshots, extractActiveTurnTodoSnapshots, sanitizeTodoState, advanceTurnTodoState, formatDurationZh, formatTodoSnapshotBlock, formatCompactionCheckpoint,
  formatMessage, messageGroups, extractDeliveries, extractActiveTurnDeliveries, recentContext, dedupChronological, boundDeliveries, boundCompactedDeliveries, collectDeliveries, collectSummaryDeliveries, flattenSummarization,
};
