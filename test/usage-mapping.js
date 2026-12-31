'use strict';
// Offline usage-contract regression. No official runtime, credentials or host changes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createGateway, usageFor, normalizeTurnUsage, mergeTurnUsage, reconcileFoldedUsed } = require('../lib/server');
let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('PASS ' + name); }
  catch (error) { failed++; console.error('FAIL ' + name + '\n' + error.stack); }
}
const rawUsage = (input = 100000, output = 32000, cache = 80000) => ({ inputTokens: input - cache, cachedReadTokens: cache, cachedWriteTokens: 0, outputTokens: output, thoughtTokens: 8000, totalTokens: input + output });
const measuredStats = raw => ({ usagePromptCount: 1, turnUsage: normalizeTurnUsage(raw), contextUsed: raw.totalTokens });
function unavailable(usage) {
  for (const key of ['prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens', 'total_tokens', 'prompt_tokens_details', 'input_tokens_details', 'completion_tokens_details', 'output_tokens_details']) {
    assert.equal(usage[key], undefined, key + ' must be absent, not a fabricated zero or estimate');
  }
  assert.equal(usage.usage_status, 'unavailable');
}
function frames(text) {
  return text.split(/\r?\n\r?\n/).map(frame => /^data: (.+)$/m.exec(frame)?.[1]).filter(x => x && x !== '[DONE]').map(JSON.parse);
}
async function fixture(api, { bridge = false, watermarks = [132000], terminal = rawUsage(), fragments = false, late = false, parallel = false, partial = false, nativeTool = false, nudge = false, handoff = false, noFinalText = false, steer = false } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'usage-contract-'));
  const logs = [], responses = [], emitted = [], texts = [], deltas = [];
  let emitBetween;
  let bridgeUrl, prompts = 0, sessions = 0, cancelled = 0;
  const cfg = { bind: '127.0.0.1', port: 0, source: path.join(dir, 'config.json'), defaultModel: 'test', bridgeTools: bridge, toolPolicy: 'all', highContextThrottleMs: 0, promptTimeoutMs: 10000, promptIdleTimeoutMs: 10000, maxSessions: 5 };
  const acp = {
    policyBySession: new Map(), start: async () => {}, discover: async () => {}, cwdFor: async () => dir,
    resolveModel: x => x, status: () => ({ ready: true }), notify: method => { if (method === 'session/cancel') cancelled++; },
    request: async (method, p) => {
      if (method === 'session/new') { sessions++; bridgeUrl = p.mcpServers?.[0]?.url; return { sessionId: 'usage-contract-' + sessions }; }
      if (method !== 'session/prompt') return {};
      prompts++;
      const emit = update => { emitted.push(update); acp.onNotification({ method: 'session/update', params: { sessionId: p.sessionId, update } }); };
      const watermark = used => { if (used !== null && used !== undefined) emit({ sessionUpdate: 'usage_update', used, size: 256000 }); };
      const text = (kind, value) => {
        if (fragments) { for (const piece of value.match(/.{1,13}/gs) || []) emit({ sessionUpdate: kind, content: { type: 'text', text: piece } }); }
        else emit({ sessionUpdate: kind, content: { type: 'text', text: value } });
      };
      emitBetween = value => text('agent_message_chunk', value);
      if (steer && prompts > 1) { text('agent_message_chunk', 'NEW'); return { stopReason: 'end_turn', usage: terminal }; }
      if (nudge && prompts === 1) return { stopReason: 'end_turn', usage: rawUsage(10000, 10, 1000) };
      if (nativeTool) emit({ sessionUpdate: 'tool_call', toolCallId: 'native', kind: 'read', title: 'native read' });
      const tool = async (i, j = 0) => {
        const r = await fetch(bridgeUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: i * 10 + j, method: 'tools/call', params: { name: 'Read', arguments: { path: `fixture-${i}-${j}.txt` } } }) });
        assert.equal(r.status, 200); await r.text();
      };
      if (!bridge) {
        text('agent_message_chunk', 'a'.repeat(96000));
        text('agent_thought_chunk', 't'.repeat(32000));
        for (const used of watermarks) watermark(used);
      } else {
        for (let i = 0; i < watermarks.length; i++) {
          text('agent_message_chunk', handoff ? (i === 0 ? 'FIRST' : 'NEXT') : 'a'.repeat(80));
          text('agent_thought_chunk', 't'.repeat(40));
          if (!late) watermark(watermarks[i]);
          const cancelBefore = cancelled;
          if (parallel) await Promise.all([tool(i, 0), tool(i, 1)]);
          else await tool(i);
          if (cancelled !== cancelBefore) { text('agent_message_chunk', 'STALE_'); return { stopReason: 'cancelled' }; }
          if (late) watermark(watermarks[i]);
        }
        if (!noFinalText) text('agent_message_chunk', handoff ? 'DONE' : 'done');
      }
      return { stopReason: 'end_turn', ...(terminal === null ? {} : { usage: terminal }) };
    },
  };
  const gateway = createGateway({ acp, limiter: { run: fn => fn(), stats: () => ({}) }, getConfig: () => cfg, log: line => logs.push(line) });
  const tool = { name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } };
  let history = [{ role: 'user', content: 'request content' }], deferred = [];
  try {
    const port = await gateway.listen([0]);
    for (let step = 0; step < 20; step++) {
      const req = { model: 'test', stream: true, prompt_cache_key: 'usage-contract', ...(api === 'responses' ? { input: history } : { messages: history }) };
      if (bridge) req.tools = api === 'responses' ? [{ type: 'function', ...tool }] : [{ type: 'function', function: tool }];
      const r = await fetch(`http://127.0.0.1:${port}/v1/${api === 'responses' ? 'responses' : 'chat/completions'}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(req) });
      const body = await r.text(); assert.equal(r.status, 200, body.slice(-1000));
      const events = frames(body); let calls, usage;
      if (api === 'responses') {
        const final = events.find(e => e.type === 'response.completed')?.response; assert.ok(final, body.slice(-1000));
        usage = final.usage; calls = final.output.filter(x => x.type === 'function_call');
        history.push(...final.output);
      } else {
        usage = events.findLast(e => e.usage)?.usage;
        calls = events.flatMap(e => e.choices?.[0]?.delta?.tool_calls || []).filter(x => x.id);
        history.push({ role: 'assistant', content: events.map(e => e.choices?.[0]?.delta?.content || '').join(''), ...(calls.length ? { tool_calls: calls } : {}) });
      }
      assert.ok(usage); responses.push(usage);
      texts.push(api === 'chat' ? events.map(e => e.choices?.[0]?.delta?.content || '').join('') : events.find(e => e.type === 'response.completed').response.output.filter(x => x.type === 'message').flatMap(x => x.content).map(x => x.text).join(''));
      deltas.push(api === 'chat' ? events.map(e => e.choices?.[0]?.delta?.content || '').join('') : events.filter(e => e.type === 'response.output_text.delta').map(e => e.delta).join(''));
      if (!calls.length) break;
      if (handoff && step === 0) emitBetween('BETWEEN_');
      if (handoff && partial && step === 1) emitBetween('PARTIAL_');
      if (steer && step === 0) { history.push({ role: 'user', content: 'new direction' }); continue; }
      const results = calls.map(call => api === 'responses' ? { type: 'function_call_output', call_id: call.call_id, output: 'r'.repeat(400) } : { role: 'tool', tool_call_id: call.id, content: 'r'.repeat(400) });
      if (partial && results.length === 2 && deferred.length === 0) { deferred = results.slice(1); history.push(results[0]); }
      else if (deferred.length) { history.push(...deferred); deferred = []; }
      else history.push(...results);
    }
    assert.ok(responses.length < 20, 'fixture must terminate');
    return { responses, texts, deltas, logs, prompts, sessions, cancelled, emitted };
  } finally { await gateway.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}
(async () => {
  await check('single unsplit terminal maps input plus cache, not post-output watermark', () => {
    const raw = rawUsage(); const u = usageFor('', '', '', measuredStats(raw));
    assert.equal(u.prompt_tokens, 100000); assert.equal(u.completion_tokens, 32000); assert.equal(u.total_tokens, 132000);
    assert.deepEqual(u.prompt_tokens_details, { cached_tokens: 80000 }); assert.deepEqual(u.completion_tokens_details, { reasoning_tokens: 8000 });
    assert.equal(u.context_used, 132000); assert.equal(u.usage_status, 'measured');
  });
  await check('context occupancy and pending output are never standard input', () => {
    const u = usageFor('prompt', 'answer', 'thought', { contextUsed: 100000, pendingDeltaTokens: 32000 });
    unavailable(u); assert.equal(u.context_used, 132000); assert.ok(u.observed_output_tokens > 0);
  });
  await check('park and cumulative terminal usage cannot be split or cache-scaled', () => {
    for (const terminal of [null, rawUsage(900000, 90000, 800000)]) {
      const u = usageFor('', '', '', { usagePromptCount: 1, isBridgedTurn: true, parkedBatches: 3, contextUsed: 25328, legOutputTokens: 12.5, legThoughtTokens: 2.5, turnUsage: terminal });
      unavailable(u); assert.equal(u.observed_output_tokens, 16); assert.equal(u.context_used, 25328);
      if (terminal) assert.equal(u.acp_turn_usage.cachedReadTokens, 800000);
    }
  });
  await check('normalization distinguishes absence, invalid and explicit zero', () => {
    const absent = normalizeTurnUsage({ outputTokens: 10 }); assert.equal(absent.inputTokens, undefined);
    const zero = normalizeTurnUsage({ input_tokens: 0, output_tokens: 0, cached_read_tokens: 0, total_tokens: 0 });
    assert.equal(zero.inputTokens, 0); assert.equal(zero.outputTokens, 0);
    for (const value of [null, -1, Infinity, NaN, true]) assert.equal(normalizeTurnUsage({ inputTokens: value, outputTokens: 10 }).inputTokens, undefined);
    unavailable(usageFor('', '', '', measuredStats(zero)));
  });
  await check('missing input/cache/output/total never yields a partial standard usage anchor', () => {
    for (const key of ['inputTokens', 'cachedReadTokens', 'outputTokens', 'totalTokens']) {
      const raw = rawUsage(); delete raw[key]; unavailable(usageFor('', '', '', measuredStats(raw)));
    }
  });
  await check('aggregate counters add across nudges without inventing missing buckets', () => {
    const a = normalizeTurnUsage(rawUsage(1000, 100, 500)), b = normalizeTurnUsage(rawUsage(2000, 200, 800));
    const combined = mergeTurnUsage(a, b); assert.equal(combined.inputTokens, 1700); assert.equal(combined.cachedReadTokens, 1300); assert.equal(combined.outputTokens, 300);
    assert.equal(combined.totalTokens, 3300);
    assert.equal(mergeTurnUsage(a, normalizeTurnUsage({ outputTokens: 10 })).inputTokens, undefined);
    unavailable(usageFor('', '', '', { ...measuredStats(rawUsage()), usagePromptCount: 2 }));
  });
  await check('tool activity, mismatched/folded watermark, carryover, diverged session, cancellation and inconsistent totals fail closed', () => {
    for (const extra of [
      { usageHasTools: true },
      { usageWatermark: 900000 },
      { usageWatermarkFolded: true },
      { usageMultipleUpdates: true },
      { hasInjectedCarryover: true },
      { sessionContextDiverged: true },
      { isSummarize: true },
      { task: { cancelled: true } },
    ]) unavailable(usageFor('', '', '', { ...measuredStats(rawUsage()), ...extra }));
    const raw = rawUsage(); raw.totalTokens++; unavailable(usageFor('', '', '', measuredStats(raw)));
  });
  await check('reconcileFoldedUsed unfolds clean multi-call folds and fails closed on unmatchable spikes', () => {
    // Single-call updates pass through untouched
    assert.deepEqual(reconcileFoldedUsed({ rawUsed: 9007199254740991, baseUsed: 20000, maxFoldCalls: 1, maxSize: 256000 }), { value: 9007199254740991, folded: false, anomaly: false });
    // Genuine contraction passes through untouched
    assert.deepEqual(reconcileFoldedUsed({ rawUsed: 25328, baseUsed: 256844, deltaUsed: 500, maxFoldCalls: 4, maxSize: 1048576 }), { value: 25328, folded: false, anomaly: false });
    // Clean 3x multi-call fold unfolds cleanly without anomaly
    const unfolded = reconcileFoldedUsed({ rawUsed: 150000, baseUsed: 48000, deltaUsed: 4000, maxFoldCalls: 4, maxSize: 1048576 });
    assert.equal(unfolded.folded, true); assert.equal(unfolded.anomaly, false);
    assert.ok(unfolded.value >= 50000 && unfolded.value <= 53000, 'unfolded value should stay near baseline+delta: ' + unfolded.value);
    // Unmatchable multi-call spike fails closed (never accepts rawUsed)
    const spike = reconcileFoldedUsed({ rawUsed: 400000, baseUsed: 20000, deltaUsed: 1000, maxFoldCalls: 2, maxSize: 1048576 });
    assert.equal(spike.folded, true); assert.equal(spike.anomaly, true); assert.equal(spike.value, 21000);
    // Unmatchable over-window spike with unknown baseline fails closed with null value
    const overWindow = reconcileFoldedUsed({ rawUsed: 2000000, baseUsed: 0, deltaUsed: 0, maxFoldCalls: 2, maxSize: 256000 });
    assert.equal(overWindow.folded, true); assert.equal(overWindow.anomaly, true); assert.equal(overWindow.value, null);
  });
  await check('explicit zero uncached input with positive cached input remains valid', () => {
    const u = usageFor('', '', '', measuredStats(rawUsage(80000, 32000, 80000))); assert.equal(u.prompt_tokens, 80000); assert.equal(u.prompt_tokens_details.cached_tokens, 80000);
  });
  await check('Chat park emits streamed text once, including fragmented output and partial parallel refill', async () => {
    const f = await fixture('chat', { bridge: true, watermarks: [132000], fragments: true, parallel: true, partial: true });
    assert.deepEqual(f.texts, ['a'.repeat(80), '', 'done']);
  });
  for (const api of ['responses', 'chat']) {
    await check(api + ': late text precedes new output and a second park without loss or duplication', async () => {
      const f = await fixture(api, { bridge: true, handoff: true, watermarks: [132000, 140000] });
      assert.deepEqual(f.texts, ['FIRST', 'BETWEEN_NEXT', 'DONE']); assert.deepEqual(f.deltas, f.texts);
    });
    await check(api + ': late text is delivered even when resume finishes without a new chunk', async () => {
      const f = await fixture(api, { bridge: true, handoff: true, noFinalText: true });
      assert.deepEqual(f.texts, ['FIRST', 'BETWEEN_']); assert.deepEqual(f.deltas, f.texts);
    });
    await check(api + ': partial parallel refill retains late text until the accepted full resume', async () => {
      const f = await fixture(api, { bridge: true, handoff: true, parallel: true, partial: true });
      assert.deepEqual(f.texts, ['FIRST', '', 'BETWEEN_PARTIAL_DONE']); assert.deepEqual(f.deltas, f.texts);
    });
    await check(api + ': cancelling a parked generation never leaks buffered or obsolete text into steering', async () => {
      const f = await fixture(api, { bridge: true, handoff: true, steer: true });
      assert.deepEqual(f.texts, ['FIRST', 'NEW']); assert.deepEqual(f.deltas, f.texts); assert.ok(f.cancelled >= 1); assert.equal(f.prompts, 2);
    });
    await check(`${api}: exact terminal wire input excludes output, cache and reasoning retained`, async () => {
      const f = await fixture(api); const u = f.responses[0]; assert.equal(u.input_tokens ?? u.prompt_tokens, 100000); assert.equal(u.output_tokens ?? u.completion_tokens, 32000); assert.equal(u.total_tokens, 132000); assert.equal(f.prompts, 1);
    });
    await check(`${api}: no-watermark terminal still uses complete unsplit counters`, async () => {
      const f = await fixture(api, { watermarks: [] }); assert.equal(f.responses[0].input_tokens ?? f.responses[0].prompt_tokens, 100000);
    });
    await check(`${api}: missing terminal stays unavailable while preserving raw acp_context`, async () => {
      const f = await fixture(api, { terminal: null }); unavailable(f.responses[0]); assert.equal(f.responses[0].context_used, 132000); assert.equal(f.responses[0].acp_context.used, 132000);
    });
    await check(`${api}: duplicate watermark is harmless, genuine contraction stays unavailable and preserves drop`, async () => {
      const duplicate = await fixture(api, { watermarks: [132000, 132000] }); assert.equal(duplicate.responses[0].usage_status, 'measured');
      const drop = await fixture(api, { watermarks: [256844, 25328] }); unavailable(drop.responses[0]); assert.equal(drop.responses[0].context_used, 25328); assert.equal(drop.responses[0].acp_context.used, 25328); assert.equal(drop.sessions, 1);
    });
    await check(`${api}: native tools and multiple prompt nudges stay unavailable without masquerading as measured`, async () => {
      const native = await fixture(api, { nativeTool: true }); unavailable(native.responses[0]); assert.equal(native.responses[0].acp_context.used, 132000);
      const nudge = await fixture(api, { nudge: true }); unavailable(nudge.responses[0]); assert.equal(nudge.prompts, 2); assert.equal(nudge.responses[0].acp_turn_usage.prompt_count, 2); assert.equal(nudge.responses[0].acp_context.used, 132000);
    });
    for (const late of [false, true]) await check(`${api}: multi-leg ${late ? 'late' : 'current'} watermarks and cumulative terminal stay unavailable`, async () => {
      const f = await fixture(api, { bridge: true, watermarks: [184000, 192000, 25328], terminal: rawUsage(900000, 90000, 800000), late, fragments: true });
      assert.equal(f.responses.length, 4); assert.equal(f.prompts, 1); assert.equal(f.sessions, 1);
      for (const u of f.responses) { unavailable(u); assert.ok(Number.isFinite(u.observed_output_tokens)); }
      if (late) { assert.equal(f.responses.at(-1).acp_context.used, 25328); assert.ok(f.responses.at(-1).context_used >= 25328 && f.responses.at(-1).context_used < 26000); }
      assert.equal(f.responses.at(-1).acp_turn_usage.cachedReadTokens, 800000);
      assert.equal(f.responses.at(-1).observed_output_tokens, 1);
    });
    await check(`${api}: parallel tools with partial refill do not emit duplicate standard counts`, async () => {
      const f = await fixture(api, { bridge: true, watermarks: [132000], parallel: true, partial: true }); assert.equal(f.responses.length, 3);
      for (const u of f.responses) unavailable(u);
    });
  }
  await check('contextDiverged persists across turns after tool use, and folded spikes never pollute acp_context or observations', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'usage-plan1-'));
    let sessions = 0, turn = 0;
    const cfg = { bind: '127.0.0.1', port: 0, source: path.join(dir, 'config.json'), defaultModel: 'test', bridgeTools: false, toolPolicy: 'all', highContextThrottleMs: 0, promptTimeoutMs: 10000, promptIdleTimeoutMs: 10000, maxSessions: 5 };
    const acp = {
      policyBySession: new Map(), start: async () => {}, discover: async () => {}, cwdFor: async () => dir,
      resolveModel: x => x, status: () => ({ ready: true }), notify: () => {},
      request: async (method, p) => {
        if (method === 'session/new') return { sessionId: 'plan1-sid-' + (++sessions) };
        if (method !== 'session/prompt') return {};
        turn++;
        const emit = update => acp.onNotification({ method: 'session/update', params: { sessionId: p.sessionId, update } });
        if (turn === 1) {
          // Early watermark BEFORE native tool_call: tool_call must invalidate finalLegAligned
          // so terminal reconciliation updates context_used to unfolded legInputTotal (not frozen at 10000).
          emit({ sessionUpdate: 'usage_update', used: 10000, size: 256000 });
          emit({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: 'read' });
          emit({ sessionUpdate: 'tool_call', toolCallId: 't2', kind: 'read', title: 'read2' });
          // Folded 3x spike (90000 vs baseline 10000) must be blocked from observations / acp_context
          emit({ sessionUpdate: 'usage_update', used: 90000, size: 256000 });
          emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tool done' } });
          return { stopReason: 'end_turn', usage: { inputTokens: 12000, cachedReadTokens: 30000, cachedWriteTokens: 0, outputTokens: 100, thoughtTokens: 0, totalTokens: 42100 } };
        }
        // Turn 2: pure-text single-leg on the SAME diverged session must stay unavailable (not measured)
        emit({ sessionUpdate: 'usage_update', used: 45000, size: 256000 });
        emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'follow up' } });
        return { stopReason: 'end_turn', usage: { inputTokens: 10000, cachedReadTokens: 34000, cachedWriteTokens: 0, outputTokens: 1000, thoughtTokens: 0, totalTokens: 45000 } };
      },
    };
    const gateway = createGateway({ acp, limiter: { run: fn => fn(), stats: () => ({}) }, getConfig: () => cfg, log: () => {} });
    try {
      const port = await gateway.listen([0]);
      const postReq = async (input, key = 'diverged-k') => {
        const r = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'test', stream: false, prompt_cache_key: key, input }),
        });
        const receipt = r.headers.get('x-antigravity-acp-context-id');
        const body = await r.json();
        const obs = await fetch(`http://127.0.0.1:${port}/v1/antigravity/context/${receipt}`).then(x => x.json());
        return { body, obs };
      };
      const r1 = await postReq([{ role: 'user', content: 'run native tools' }]);
      unavailable(r1.body.usage);
      // Folded spike (90000) must NOT overwrite the clean observation (10000)
      assert.equal(r1.body.usage.acp_context.used, 10000);
      assert.equal(r1.obs.observation.used, 10000);
      // finalLegAligned was invalidated by tool_call + folded spike, so terminal reconciliation updated context_used past 10000
      assert.ok(r1.body.usage.context_used > 10000 && r1.body.usage.context_used < 50000, 'terminal reconciliation must update context_used: ' + r1.body.usage.context_used);
      const r2 = await postReq([
        { role: 'user', content: 'run native tools' },
        { role: 'assistant', content: 'tool done' },
        { role: 'user', content: 'pure text follow up' },
      ]);
      assert.equal(sessions, 1, 'same ACP session resumed');
      unavailable(r2.body.usage);
      assert.equal(r2.body.usage.acp_context.used, 45000);
      // A brand-new clean session still emits measured on a clean single-leg pure-text turn
      const r3 = await postReq([{ role: 'user', content: 'fresh clean turn' }], 'clean-k');
      assert.equal(sessions, 2);
      assert.equal(r3.body.usage.usage_status, 'measured');
      assert.equal(r3.body.usage.input_tokens, 44000);
      assert.equal(r3.body.usage.output_tokens, 1000);
    } finally { await gateway.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  console.log(`Usage mapping: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})().catch(error => { console.error(error); process.exitCode = 1; });
