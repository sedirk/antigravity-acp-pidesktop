// PI-Desktop >=0.24.0 trusted extension tests (native contextRequestId + autoCompactAt, no host patch).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import register from '../agent/budget-status-252.mjs';
import { endpoint, receiptURL, observation, readReceipt } from '../agent/receipt.mjs';
import meterLink from '../lib/meter-link.js';
import meterStore from '../lib/meter-store.js';
import { checkpointPlan } from '../agent/checkpoint-budget.mjs';
import { createGateway } from '../lib/server.js';
import { meterService } from '../lib/meter-service.js';

const receipt = 'a'.repeat(32);
const second = 'b'.repeat(32);
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sample = (used, size) => ({ version: 1, state: 'observed', observation: { used, ...(size === undefined ? {} : { size }) } });
let serial = 0;

function harness(base = 'http://127.0.0.1:32321/v1', id = `session-${++serial}`) {
  const handlers = {};
  const cmd = {};
  const notices = [];
  const stats = { reads: 0, status: 0 };
  let reqSeq = 0;
  let model = { baseUrl: base, provider: 'custom-local', id: 'gemini-4-carbon', api: 'openai-responses' };
  const ctx = {
    get model() { return model; },
    set model(v) { model = v; },
    ui: { notify: (t) => notices.push(t), setStatus: () => stats.status++ },
    sessionManager: { getSessionId: () => id },
    getContextUsage: () => {
      stats.reads++;
      return { tokens: 131752, contextWindow: 224000, autoCompactAt: 201600 };
    },
  };
  register({ on: (n, h) => { handlers[n] = h; }, registerCommand: (n, v) => { cmd[n] = v; } });
  let waiting = false;
  const emit = (n, e = {}) => {
    if (n === 'before_provider_request') waiting = true;
    if (n === 'after_provider_response') waiting = false;
    return handlers[n](e, ctx);
  };
  emit('session_start');
  const headers = (r = receipt, extra = {}) => ({
    model: ctx.model,
    response: { status: 200, headers: { 'X-Antigravity-ACP': '1', ...(r ? { 'X-Antigravity-ACP-Context-Id': r } : {}) } },
    ...extra,
  });
  return {
    ctx,
    handlers,
    emit,
    headers,
    notices,
    stats,
    command: () => cmd['acp-context'].handler('', ctx),
    response: (r = receipt, extra = {}) => {
      const reqId = Object.prototype.hasOwnProperty.call(extra, 'contextRequestId') ? extra.contextRequestId : ++reqSeq;
      if (!waiting) emit('before_provider_request', reqId === undefined ? {} : { contextRequestId: reqId });
      return emit('after_provider_response', headers(r, { ...(reqId === undefined ? {} : { contextRequestId: reqId }), ...extra }));
    },
  };
}

async function fixture(t, fn) {
  const requests = [];
  const srv = http.createServer((req, res) => {
    requests.push({ path: req.url, headers: req.headers });
    fn(req, res);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => {
    srv.closeAllConnections();
    return new Promise((r) => srv.close(r));
  });
  return { base: `http://127.0.0.1:${srv.address().port}/v1`, requests };
}

function json(res, b) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(b));
}

test('read-only command: 0.24.0 native autoCompactAt, measured shrink/zero and observed capacity are separate from budget', async (t) => {
  let n = 41895;
  const f = await fixture(t, (_q, r) => json(r, sample(n, 1048576)));
  const h = harness(f.base);
  t.after(() => h.emit('session_shutdown'));
  // Invariant: before_provider_request must remain registered so 0.24.0 #2545 cache warming skips stateful ACP turns.
  assert.equal(typeof h.handlers.before_provider_request, 'function');
  h.response();
  await h.command();
  assert.match(h.notices.at(-1), /131,752 \/ 224,000 · 59%/);
  assert.match(h.notices.at(-1), /自动压缩线：201,600/);
  assert.match(h.notices.at(-1), /41,895 \/ 1,048,576/);
  n = 0;
  h.ctx.getContextUsage = () => ({ tokens: 131752, contextWindow: 224000, autoCompactAt: null });
  await h.command();
  assert.match(h.notices.at(-1), /自动压缩：已关闭/);
  assert.match(h.notices.at(-1), /：0 \/ 1,048,576/);
  assert.equal(h.stats.status, 0);
  assert.ok(f.requests.every((q) => !q.headers.authorization && !q.headers.cookie && q.path.endsWith(receipt)));
});

test('unmarked, non-2xx, foreign, stale model, invalid session, missing contextRequestId and missing receipt fail closed', async () => {
  for (const mode of ['never', 'unmarked', 'error', 'foreign', 'stale', 'no-id', 'no-req-id']) {
    const h = harness(undefined, mode === 'no-id' ? '' : undefined);
    if (mode === 'foreign') h.ctx.model = { ...h.ctx.model, baseUrl: 'https://school.invalid/v1' };
    if (mode !== 'never') {
      h.response(
        null,
        mode === 'unmarked'
          ? { response: { status: 200, headers: {} } }
          : mode === 'error'
            ? { response: { status: 503, headers: { 'x-antigravity-acp': '1' } } }
            : mode === 'stale'
              ? { model: { ...h.ctx.model, id: 'other' } }
              : mode === 'no-req-id'
                ? { contextRequestId: undefined }
                : {},
      );
    }
    assert.equal(h.emit('session_before_compact'), undefined);
    await h.command();
    assert.match(h.notices.at(-1), /尚无已确认/);
    assert.equal(h.stats.reads, 0);
    assert.equal(h.stats.status, 0);
    h.emit('session_shutdown');
  }
  const h = harness();
  h.response(null);
  await h.command();
  assert.match(h.notices.at(-1), /尚无可归属/);
  h.emit('session_shutdown');
});

test('0.25 final validation: a retained checkpoint fits the native reserve without changing history, tool pairs or images', async t => {
  const f = await fixture(t, (_q, r) => json(r, sample(115246, 1048576)));
  const h = harness(f.base);
  t.after(() => h.emit('session_shutdown'));
  const b = { tokens: 198000, contextWindow: 223232, autoCompactAt: 200908 };
  h.ctx.getContextUsage = () => b;
  // Synthetic shape of the long-session failure; the host adds the wrapped
  // checkpoint to the actual provider request AFTER its ordinary preflight.
  const head = '## Goal\nKEEP_GOAL\n### Done\n', tail = '\n## Next Steps\nKEEP_TODO';
  const summary = head + '中'.repeat(1714) + 'x'.repeat(122158 - 1714 - head.length - tail.length) + tail;
  const checkpoint = { role: 'compactionSummary', timestamp: 2, summary, tokensBefore: 201915, resumeActiveTurn: true };
  const messages = [
    { role: 'user', timestamp: 1, content: 'retained goal' }, checkpoint,
    { role: 'assistant', timestamp: 3, content: [{ type: 'toolCall', name: 'Read', id: 'r', arguments: {path:'f'} }] },
    { role: 'toolResult', timestamp: 4, toolName: 'Read', toolCallId: 'r', content: [{type:'text', text:'DATA'}] },
    { role: 'user', timestamp: 5, content: [{type:'image', data:'AQID', mimeType:'image/png'}] },
  ];
  const finalTokens = text => b.tokens + Math.ceil((text.length + 300) / 4) + Math.ceil((text.match(/[\u3000-\u9fff]/g)?.length || 0) * .75);
  assert.ok(b.tokens < b.autoCompactAt && finalTokens(summary) >= b.contextWindow);
  const before = structuredClone(messages);
  const project = (list = messages) => h.emit('context', { messages: list });
  assert.equal(await project(), undefined, 'unconfirmed local provider');
  await h.response();
  const projected = (await project()).messages;
  assert.ok(finalTokens(projected[1].summary) < b.contextWindow);
  assert.match(projected[1].summary, /KEEP_GOAL[\s\S]*KEEP_TODO/);
  assert.deepEqual(messages, before);
  assert.deepEqual(projected, before.map((m, i) => i === 1 ? {...m, summary:projected[1].summary} : m));
  const other = { ...checkpoint, summary: summary.replace('xxxx', 'xxxy') };
  assert.notEqual((await project([other])).messages[0].summary, projected[1].summary, 'distinct checkpoints stay distinct');
  b.tokens = 35000;
  assert.deepEqual((await project()).messages, projected, 'stable signature across budget samples');
  assert.equal(await project([{ ...checkpoint, summary: 'short' }]), undefined);
  assert.equal(await project([{ ...checkpoint, role: 'user', content: summary }]), undefined);
  assert.equal(await project([{ ...checkpoint, summary: '[context rollover: a new context window was started without summarizing conversation history]' }]), undefined);
  assert.equal(await project(projected), undefined);
  b.autoCompactAt = null;
  assert.equal(await project(), undefined);
  b.autoCompactAt = 200908;
  h.emit('session_before_compact');
  assert.equal(await project(), undefined);
  h.emit('session_compact_failed');
  h.ctx.model = { ...h.ctx.model, baseUrl: 'https://not-the-gateway.invalid/v1' };
  assert.equal(await project(), undefined);
});

test('multiple CJK and ASCII checkpoints share the reserve without clipping the window marker or small checkpoints', () => {
  const b = { limit: 100000, at: 90000 };
  const checkpoint = summary => ({ role: 'compactionSummary', timestamp: 1, summary });
  const marker = checkpoint('[context rollover: a new context window was started without summarizing conversation history]');
  const input = [checkpoint('<summary>\n' + '长😀'.repeat(12000) + '\n</summary>'), checkpoint('z'.repeat(20000)), marker, checkpoint('short')];
  const { messages } = checkpointPlan(input, b)();
  assert.match(messages[0].summary, /<summary>[\s\S]*<\/summary>$/);
  for (const { summary } of messages) {
    assert.ok(Buffer.byteLength(summary) <= 3 * ((b.limit - b.at) / input.length - 256));
    assert.ok(summary.isWellFormed());
  }
  assert.deepEqual(messages.slice(2), input.slice(2));
  assert.equal(checkpointPlan(messages, b), undefined);
  assert.equal(checkpointPlan(input, { limit: 1000, at: 900 }), undefined);
});

test('cold checkpoint projection requires the active gateway origin over private IPC, not just localhost', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-checkpoint-'));
  const config = { source: join(dir, 'config.json'), bind: '127.0.0.1' };
  const gw = createGateway({ acp: {}, limiter: {}, getConfig: () => config });
  const link = meterService(gw, async () => null);
  const h = harness('http://127.0.0.1:1/v1');
  t.after(() => { h.emit('session_shutdown'); link.close(); gw.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.ok(await link.ready);
  assert.equal(await meterLink.gatewayOrigin(), undefined, 'not yet listening');
  const port = await gw.listen([0]);
  const messages = [{ role: 'compactionSummary', timestamp: 1, summary: '长'.repeat(36000) }];
  const project = () => h.emit('context', {messages});
  assert.equal(await project(), undefined);
  h.ctx.model = { ...h.ctx.model, baseUrl: `http://127.0.0.1:${port}/v1` };
  const cancelled = project();
  h.ctx.signal = AbortSignal.abort();
  assert.equal(await cancelled, undefined);
  h.ctx.signal = undefined;
  const switched = project();
  h.ctx.model = { ...h.ctx.model, id: 'different' };
  assert.equal(await switched, undefined);
  const guarded = await project();
  assert.ok(guarded.messages[0].summary.length < 224000 - 201600);
  assert.equal(link.peekSession(h.ctx.sessionManager.getSessionId()), null);
  await h.command();
  assert.match(h.notices.at(-1), /尚无已确认/, 'endpoint ownership does not bind a meter receipt');
  gw.close();
  assert.equal(await project(), undefined);
  link.close();
  assert.equal(await project(), undefined);
});

test('compaction retains labelled pre-sample, shows native autoCompactAt and never vetoes compaction', async (t) => {
  const f = await fixture(t, (_q, r) => json(r, sample(12)));
  const h = harness(f.base);
  t.after(() => h.emit('session_shutdown'));
  await h.response();
  await h.command();
  assert.match(h.notices.at(-1), /：12/);
  h.ctx.getContextUsage = () => ({ tokens: 201904, contextWindow: 224000, autoCompactAt: 201600 });
  assert.equal(h.emit('session_before_compact', { reason: 'threshold' }), undefined);
  const original = h.ctx.model;
  h.ctx.model = { ...original, id: 'summary-only' };
  await h.response(second);
  h.ctx.model = original;
  assert.equal(f.requests.length, 2, 'the inline summary cannot establish an ACP step');
  assert.equal(h.emit('session_compact'), undefined);
  h.ctx.getContextUsage = () => ({ tokens: 38655, contextWindow: 224000, autoCompactAt: 201600 });
  await h.command();
  assert.match(h.notices.at(-1), /38,655/);
  assert.match(h.notices.at(-1), /201,600/);
  assert.match(h.notices.at(-1), /压缩前采样：201,904/);
  assert.match(h.notices.at(-1), /尚无可归属/);
  assert.equal(h.stats.status, 0);
});

test('late receipt across replacement, active model switch, runner replacement and aborted request never leaks', async (t) => {
  let held;
  let seen;
  const arrived = new Promise((r) => { seen = r; });
  const f = await fixture(t, (q, r) => {
    if (q.url.endsWith(receipt)) {
      held = r;
      seen();
    } else {
      json(r, sample(7));
    }
  });
  const h = harness(f.base, 'replace');
  h.response();
  const first = h.command();
  await arrived;
  h.response(second);
  held.end(JSON.stringify(sample(999)));
  await first;
  await h.command();
  assert.equal(h.notices.length, 1);
  assert.match(h.notices.at(-1), /：7/);
  assert.ok(!h.notices.some((text) => text.includes('999')));

  h.ctx.model = { ...h.ctx.model, id: 'new-model' };
  await h.command();
  assert.match(h.notices.at(-1), /尚无已确认/);

  const h2 = harness(f.base, 'replace');
  h.emit('session_shutdown');
  h2.response(second);
  await h2.command();
  assert.match(h2.notices.at(-1), /：7/);
  h2.emit('message_end', { message: { role: 'assistant', stopReason: 'aborted' } });
  await h2.command();
  assert.match(h2.notices.at(-1), /尚无可归属/);
  h2.emit('agent_end');
  h2.response(second);
  await h2.command();
  assert.match(h2.notices.at(-1), /尚无可归属/);
  h2.emit('session_shutdown');
});

test('remote/redirect/oversized/corrupt/timeout are not observations or source of external traffic', async (t) => {
  for (const baseUrl of ['https://school.invalid/v1', 'file:///x', 'http://u:p@127.0.0.1/v1', 'http://not-localhost.test/v1', 'http://127.0.0.1/v1?x=y']) {
    assert.equal(endpoint({ baseUrl }), undefined);
  }
  assert.equal(receiptURL({ baseUrl: 'http://localhost:5/v1' }, '../secret'), undefined);
  for (const o of [{ used: -1 }, { used: 2.1 }, { used: '12' }, { used: 5, size: 0 }, { used: Number.MAX_SAFE_INTEGER + 1 }]) {
    assert.equal(observation({ version: 1, state: 'observed', observation: o }), undefined);
  }
  let mode = 'redirect';
  const f = await fixture(t, (_q, r) => {
    if (mode === 'redirect') {
      r.writeHead(302, { Location: '/not-allowed' });
      r.end();
    } else if (mode === 'big') {
      json(r, { x: 'x'.repeat(2048) });
    } else if (mode === 'bad') {
      r.writeHead(200, { 'Content-Type': 'application/json' });
      r.end('{');
    }
  });
  const url = receiptURL({ baseUrl: f.base }, receipt);
  for (mode of ['redirect', 'big', 'bad', 'timeout']) {
    assert.equal(await readReceipt(url, new AbortController().signal), undefined);
  }
  assert.equal(f.requests.length, 4);
});

test('two concurrent sessions stay isolated with zero status fallback', async (t) => {
  const f = await fixture(t, (q, r) => json(r, sample(q.url.endsWith(receipt) ? 2 : 200, 512)));
  const a = harness(f.base);
  const b = harness(f.base);
  a.response();
  b.response(second);
  await Promise.all([a.command(), b.command()]);
  assert.match(a.notices.at(-1), /2 \/ 512/);
  assert.match(b.notices.at(-1), /200 \/ 512/);
  a.emit('session_shutdown');
  await b.command();
  assert.match(b.notices.at(-1), /200 \/ 512/);
  assert.equal(a.stats.status + b.stats.status, 0);
  b.emit('session_shutdown');
});

test('observations while streaming are readable; next request clears prior reading before headers', async (t) => {
  let state = 'pending';
  const f = await fixture(t, (_q, r) => json(r, { version: 1, state, ...(state === 'pending' ? { observation: { used: 0, size: 8192 } } : {}) }));
  const h = harness(f.base);
  t.after(() => h.emit('session_shutdown'));
  h.response();
  await h.command();
  assert.match(h.notices.at(-1), /：0 \/ 8,192/);
  assert.equal(h.emit('before_provider_request', { contextRequestId: 99, payload: {} }), undefined);
  await h.command();
  assert.match(h.notices.at(-1), /尚无可归属/);
  assert.equal(f.requests.length, 1);
  state = 'unavailable';
  h.response(second, { contextRequestId: 100 });
  await h.command();
  assert.match(h.notices.at(-1), /尚无可归属/);
  assert.equal(h.stats.status, 0);
});

test('0.24.0 native contextRequestId pairs out-of-order headers accurately and rejects missing IDs', async (t) => {
  const f = await fixture(t, (q, r) => json(r, sample(q.url.endsWith(receipt) ? 111 : 222)));
  const h = harness(f.base);
  t.after(() => h.emit('session_shutdown'));
  await h.response(second, { contextRequestId: 1 });
  for (const reverse of [true, false]) {
    h.emit('before_provider_request', { contextRequestId: 10 });
    h.emit('before_provider_request', { contextRequestId: 11 });
    for (const [n, id] of reverse ? [[second, 11], [receipt, 10]] : [[receipt, 10], [second, 11]]) {
      await h.emit('after_provider_response', h.headers(n, { contextRequestId: id }));
    }
    await h.command();
    assert.match(h.notices.at(-1), /：222/);
  }
  // Without contextRequestId (legacy <0.24.0 host), strict pairing fails closed without hijacking prior reading.
  h.emit('before_provider_request', {});
  await h.emit('after_provider_response', h.headers(receipt, {}));
  await h.command();
  assert.match(h.notices.at(-1), /尚无可归属/);

  await h.response(second, { contextRequestId: 12 });
  await h.command();
  assert.match(h.notices.at(-1), /：222/);
});

test('a summary cannot establish the first ACP reading, even if its headers arrive after the checkpoint', async (t) => {
  const f = await fixture(t, (_q, r) => json(r, sample(75)));
  const h = harness(f.base);
  t.after(() => h.emit('session_shutdown'));
  h.emit('session_before_compact');
  h.emit('before_provider_request', { contextRequestId: 1 });
  h.emit('session_compact');
  await h.emit('after_provider_response', h.headers(receipt, { contextRequestId: 1 }));
  await h.command();
  assert.match(h.notices.at(-1), /尚无已确认/);
  assert.equal(f.requests.length, 0);
  await h.response(second, { contextRequestId: 2 });
  await h.command();
  assert.match(h.notices.at(-1), /：75/);
});

test('meterLink publishes budget with native autoCompactAt, stays steady across next turn start, and drops on shutdown', async (t) => {
  const received = [];
  const listener = meterLink.listen((m) => received.push(m));
  assert.equal(await listener.ready, true);
  t.after(() => listener.close());
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const f = await fixture(t, (_q, r) => json(r, sample(41895, 1048576)));
  const h = harness(f.base, 'meter-0240-session');
  await h.response(receipt, { contextRequestId: 1 });
  for (let i = 0; i < 40 && !received.some((m) => m.sessionId === 'meter-0240-session' && m.phase === 'sample'); i++) {
    await wait(15);
  }
  const sampleMsg = received.find((m) => m.sessionId === 'meter-0240-session' && m.phase === 'sample');
  assert.ok(sampleMsg);
  assert.equal(sampleMsg.budget?.tokens, 131752);
  assert.equal(sampleMsg.budget?.limit, 224000);
  assert.equal(sampleMsg.budget?.autoCompactAt, 201600);
  // Next turn / tool loop request must not drop the last confirmed reading (prevents context card flicker).
  h.emit('agent_start');
  h.emit('before_provider_request', { contextRequestId: 2, payload: {} });
  await wait(50);
  assert.equal(received.some((m) => m.sessionId === 'meter-0240-session' && m.phase === 'drop'), false);
  h.emit('session_shutdown');
  for (let i = 0; i < 40 && !received.some((m) => m.sessionId === 'meter-0240-session' && m.phase === 'drop'); i++) {
    await wait(15);
  }
  assert.ok(received.some((m) => m.sessionId === 'meter-0240-session' && m.phase === 'drop'));
});

test('v2.5.2: post-compaction resamples budget instead of dropping, failed compaction restores upstream, and agent_end waits for IPC delivery', async (t) => {
  const received = [];
  const listener = meterLink.listen((m) => received.push(m));
  assert.equal(await listener.ready, true);
  t.after(() => listener.close());
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const f = await fixture(t, (_q, r) => json(r, sample(41895, 1048576)));
  const h = harness(f.base, 'meter-252-compact');
  t.after(() => h.emit('session_shutdown'));
  // Single-step happens-before barrier: after await h.response + await agent_end, IPC sample is already received without polling
  await h.response(receipt, { contextRequestId: 1 });
  await h.emit('agent_end');
  assert.ok(received.some((m) => m.sessionId === 'meter-252-compact' && m.phase === 'sample' && m.budget?.tokens === 131752));

  // Failed compaction restores both budget and /acp-context upstream without drop
  h.emit('session_before_compact', { reason: 'manual' });
  assert.equal(h.emit('session_compact_failed'), undefined);
  for (let i = 0; i < 40 && !received.some((m) => m.sessionId === 'meter-252-compact' && m.afterCompact === true && !m.clearUpstream); i++) {
    await wait(15);
  }
  assert.ok(received.some((m) => m.sessionId === 'meter-252-compact' && m.phase === 'sample' && m.afterCompact === true && !m.clearUpstream));
  assert.equal(received.some((m) => m.sessionId === 'meter-252-compact' && m.phase === 'drop'), false);
  await h.command();
  assert.match(h.notices.at(-1), /41,895 \/ 1,048,576/);

  // Successful compaction resamples fresh post-compact budget with clearUpstream: true (never drops card)
  h.emit('session_before_compact', { reason: 'threshold' });
  h.ctx.getContextUsage = () => ({ tokens: 32000, contextWindow: 224000, autoCompactAt: 201600 });
  assert.equal(h.emit('session_compact'), undefined);
  for (let i = 0; i < 40 && !received.some((m) => m.sessionId === 'meter-252-compact' && m.afterCompact === true && m.clearUpstream === true); i++) {
    await wait(15);
  }
  const afterCompact = received.find((m) => m.sessionId === 'meter-252-compact' && m.afterCompact === true && m.clearUpstream === true);
  assert.ok(afterCompact);
  assert.equal(afterCompact.budget?.tokens, 32000);
  assert.equal(received.some((m) => m.sessionId === 'meter-252-compact' && m.phase === 'drop'), false);
});

// Exercise the actual extension -> IPC -> store path with a shared logical clock.
async function meteredHarness(t, id) {
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  const receipts = new Map();
  const issue = (key, used) => receipts.set(key, {
    seq: receipts.size + 1, createdAt: clock.now, expiresAt: clock.now + 600000, used,
  });
  const store = meterStore.createStore((key) => {
    const o = receipts.get(key);
    return o?.expiresAt > clock.now ? o : null;
  }, Date.now, () => receipts.size);
  const frames = [];
  const listener = meterLink.listen((m) => {
    if (m.sessionId === id) frames.push({ ...m, accepted: store.accept(m) });
  });
  assert.ok(await listener.ready);
  t.after(() => listener.close());
  const f = await fixture(t, (q, r) => {
    const o = receipts.get(q.url.split('/').at(-1));
    r.setHeader('x-antigravity-acp-receipt-issued-at', String(o.createdAt));
    json(r, sample(o.used));
  });
  const h = harness(f.base, id);
  t.after(() => h.emit('session_shutdown'));
  h.emit('agent_start');
  issue(receipt, 41500);
  return { h, clock, store, issue, frames, requests: f.requests, read: () => store.read(id) };
}

test('0.25: a model switch inside a durable turn fences old headers, not the next request', async (t) => {
  const id = 'mid-turn';
  const { h, clock, store, issue, frames, read } = await meteredHarness(t, id);
  const startedAt = clock.now;
  await h.response(receipt, { contextRequestId: 1 });
  assert.equal(read().upstream.used, 41500);
  h.emit('before_provider_request', { contextRequestId: 2 });
  const late = h.headers(receipt, { contextRequestId: 2 });
  clock.now += 10;
  store.modelChanged({ sessionId: id, modelKey: 'custom-local/new-model' });
  assert.equal(read(), null);
  assert.equal(store.fencedAfter(id, startedAt), true);
  h.ctx.model = { ...h.ctx.model, id: 'new-model' };
  h.emit('session_info_changed');
  clock.now += 10;
  const requestAt = clock.now;
  // No new agent_start, even though the applied model has changed.
  h.emit('before_provider_request', { contextRequestId: 3 });
  clock.now += 10;
  issue(second, 222);
  await h.emit('after_provider_response', late);
  await h.emit('after_provider_response', h.headers(second, { contextRequestId: 3 }));
  const samples = frames.filter((m) => m.phase === 'sample');
  assert.deepEqual(samples.map((m) => [m.turnAt, m.accepted]), [[startedAt, true], [requestAt, true]]);
  assert.equal(store.accept({ ...samples[0], revision: 99, sampledAt: clock.now }), false);
  assert.equal(store.fencedAfter(id, startedAt), false);
  assert.equal(read().modelId, 'new-model');
  assert.equal(read().upstream.used, 222);
  await h.command();
  assert.match(h.notices.at(-1), /：222/);
});

test('0.25: expired receipt gives labelled history, failure restores it, success clears it even with immediate agent_settled', async (t) => {
  const { h, clock, frames, requests, read } = await meteredHarness(t, 'old-compact');
  let tokens = 9000;
  h.ctx.getContextUsage = () => ({ tokens, contextWindow: 10000, autoCompactAt: 8765 });
  await h.response();
  clock.now += 600001;
  await h.command();
  assert.match(h.notices.at(-1), /上次采样.*已过期.*41,500/);
  const old = read();
  assert.equal(old.upstreamStale, true);
  h.emit('session_before_compact');
  h.emit('session_compact_failed');
  await h.emit('agent_settled');
  assert.deepEqual(read(), old);
  await h.command();
  assert.match(h.notices.at(-1), /已过期.*41,500/);
  h.emit('session_before_compact');
  tokens = 200;
  h.emit('session_compact');
  await h.emit('agent_settled');
  assert.equal(frames.filter((m) => m.afterCompact && m.accepted).length, 2);
  assert.equal(read().budget.tokens, 200);
  assert.equal(read().budgetStale, false);
  assert.equal(read().upstream, undefined);
  assert.deepEqual(read().compaction, { before: 9000, after: 200, sampledAt: clock.now, source: 'session_compact' });
  await h.command();
  assert.match(h.notices.at(-1), /自动压缩线：8,765/);
  assert.match(h.notices.at(-1), /压缩前采样：9,000.*→ 200/);
  assert.doesNotMatch(h.notices.at(-1), /41,500/);
  assert.equal(requests.length, 1, 'do not poll or resurrect an expired credential');
});

test('actual plugin grant/index/runner and slash command (no model traffic)', { skip: !process.env.PI_TRUSTED_RUNTIME }, async () => {
  const rt = process.env.PI_TRUSTED_RUNTIME;
  const file = (...p) => pathToFileURL(join(rt, ...p)).href;
  const { createJiti } = await import(file('node_modules', 'jiti', 'lib', 'jiti-static.mjs'));
  const j = createJiti(file('package.json'), {
    moduleCache: false,
    tryNative: false,
    alias: Object.fromEntries(['plugin-sdk', 'host-runtime', 'shared', 'agent-host'].map((n) => [`@pi-desktop/${n}`, join(rt, 'packages', n, 'src', 'index.ts')])),
  });
  const { PluginRuntime } = await j.import(file('apps/desktop/electron/main/plugin-runtime.ts'));
  const { TrustedExtensionRunner } = await j.import(file('packages/agent-runtime/src/extensions/runner.ts'));
  const runtime = new PluginRuntime({
    audit() {},
    spawnProcess() {
      let receive;
      return {
        onMessage(h) { receive = h; },
        onExit() {},
        kill() {},
        postMessage(m) { queueMicrotask(() => receive({ t: 'res', id: m.id, ok: true })); },
      };
    },
  });
  const id = 'local.antigravity-acp';
  let runner;
  try {
    const m = await runtime.loadFromPath(root, ['ui.panel', 'ui.view', 'background.service']);
    assert.equal(m.version, JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')).version);
    assert.equal(runtime.rendererDescriptor(id), undefined);
    assert.deepEqual(runtime.getAgentExtensions(), []);
    await runtime.loadFromPath(root, m.permissions);
    assert.equal(runtime.rendererDescriptor(id), undefined);
    assert.equal(m.renderer, undefined);
    assert.equal(m.rendererActions, undefined);
    assert.equal(m.rendererCallMethods, undefined);
    const specs = runtime.getAgentExtensions().map((x) => ({ id: x.id, entry: x.entry, label: x.pluginName, source: 'plugin', root: x.root }));
    assert.equal(specs.length, 1);
    const ui = [];
    const mdl = { id: 'm', provider: 'pi', baseUrl: 'http://127.0.0.1:1/v1' };
    runner = new TrustedExtensionRunner({
      specs,
      bridge: {
        sessionId: 'real',
        cwd: rt,
        getModel: () => mdl,
        isIdle: () => true,
        getContextUsage: () => ({ tokens: 38177, contextWindow: 224000, autoCompactAt: 201600 }),
        publishCommands() {},
        publishDiagnostics() {},
        getAllTools: () => [],
        getActiveTools: () => [],
        requestUi: async (_s, r) => { ui.push(r); return { kind: r.kind }; },
      },
    });
    const [r] = await runner.load();
    assert.equal(r.state, 'loaded');
    assert.ok(r.commandNames.includes('acp-context'));
    await runner.emit('before_provider_request', { contextRequestId: 1, payload: {} });
    await runner.emit('after_provider_response', { contextRequestId: 1, model: mdl, response: { status: 200, headers: { 'x-antigravity-acp': '1' } } });
    assert.equal(await runner.runCommand('acp-context', ''), true);
    assert.match(ui.find((e) => e.kind === 'notify').message, /38,177 \/ 224,000/);
    assert.match(ui.find((e) => e.kind === 'notify').message, /201,600/);
    assert.ok(!ui.some((e) => e.kind === 'setStatus'));
    assert.deepEqual(runner.getDiagnostics(), []);
  } finally {
    await runner?.dispose();
    await runtime.unload(id);
  }
  assert.deepEqual(runtime.getAgentExtensions(), []);
});
