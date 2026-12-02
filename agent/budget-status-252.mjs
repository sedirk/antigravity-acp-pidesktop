// Trusted PI-Desktop agent extension for Antigravity ACP (PI-Desktop >=0.24.0).
// Relies on native contextRequestId pairing and getContextUsage().autoCompactAt (PR #2451).
// Keeping a before_provider_request handler also signals hasOpaqueCachePrefixHooks() to 0.24.0
// foreground cache warming (PR #2545), protecting stateful ACP sessions from idle prefix replays.
// Feeds /acp-context and the 0.24.0 native session context card without flickering drops between steps.
import { endpoint, receiptURL, readReceipt } from './receipt.mjs';
import meterLink from '../lib/meter-link.js';

const sendMeter = meterLink.publisher();
const fmt = (n) => n.toLocaleString('en-US');

function meter(s, phase, b, extra) {
  const m = s?.meter;
  if (!m) return Promise.resolve();
  const sampledAt = Date.now();
  m.next = sampledAt + 5000;
  const budgetPayload = phase === 'sample' && b
    ? {
      tokens: b.tokens,
      limit: b.limit,
      ...(b.at !== undefined ? { autoCompactAt: b.at } : {}),
    }
    : undefined;
  let pending = Promise.resolve();
  try {
    const p = sendMeter({
      version: 1,
      receipt: m.receipt,
      revision: ++m.revision,
      sessionId: m.id,
      providerId: m.provider,
      modelId: m.model,
      sampledAt,
      ...(m.turnAt ? { turnAt: m.turnAt } : {}),
      phase,
      ...(extra?.afterCompact === true ? { afterCompact: true } : {}),
      ...(extra?.clearUpstream === true ? { clearUpstream: true } : {}),
      ...(budgetPayload ? { budget: budgetPayload } : {}),
    });
    if (p && typeof p.then === 'function') pending = p;
  } catch { /* best-effort local IPC */ }
  if (phase === 'drop') s.meter = undefined;
  return pending;
}

const sessions = new Map();

function sid(ctx) {
  try {
    const id = ctx.sessionManager.getSessionId();
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

function key(model) {
  const u = endpoint(model);
  return u && typeof model?.id === 'string' && model.id && typeof model.provider === 'string' && model.provider
    ? JSON.stringify([model.provider, model.id, model.api ?? '', u.href.replace(/\/+$/, '')])
    : undefined;
}

function header(h, k) {
  if (!h) return undefined;
  if (typeof h.get === 'function') return h.get(k);
  return h[Object.keys(h).find((n) => n.toLowerCase() === k) ?? k];
}

function budget(ctx) {
  try {
    const u = ctx.getContextUsage?.();
    if (Number.isSafeInteger(u?.tokens) && u.tokens >= 0 && Number.isSafeInteger(u.contextWindow) && u.contextWindow > 0) {
      return {
        tokens: u.tokens,
        limit: u.contextWindow,
        at: u.autoCompactAt === null
          ? null
          : Number.isSafeInteger(u.autoCompactAt) && u.autoCompactAt > 0
            ? u.autoCompactAt
            : undefined,
      };
    }
  } catch { /* ignore */ }
  return undefined;
}

function invalidate(s) {
  s.ticket++;
  s.controller?.abort();
  s.controller = undefined;
  s.work = undefined;
  s.url = undefined;
  s.nextRead = 0;
}

function forget(s) {
  meter(s, 'drop');
  invalidate(s);
  s.confirmed = undefined;
  s.sample = undefined;
  s.before = undefined;
  s.savedUrl = undefined;
  s.savedSample = undefined;
  s.compacting = false;
  s.expect = undefined;
}

const invocation = (e) => (Number.isSafeInteger(e?.contextRequestId) && e.contextRequestId > 0 ? e.contextRequestId : undefined);

function expectHeaders(s, k, e) {
  const id = invocation(e);
  s.expect = id !== undefined && !s.compacting && !s.ended ? { k, id } : undefined;
}

function takeHeaders(s, k, e) {
  const id = invocation(e);
  const slot = s.expect;
  if (id === undefined || !slot || slot.k !== k || slot.id !== id) return false;
  s.expect = undefined;
  return true;
}

export default function register(pi) {
  const owner = {};
  const state = (ctx) => {
    const s = sessions.get(sid(ctx));
    return s?.owner === owner ? s : undefined;
  };
  const current = (ctx, s) => {
    const k = key(ctx.model);
    if (s.confirmed && k !== s.confirmed) forget(s);
    return k;
  };
  const own = (ctx, s) => !!s && !ctx.signal?.aborted && current(ctx, s) === s.confirmed && !!s.confirmed;
  const active = (ctx, s, token) => !ctx.signal?.aborted && state(ctx) === s && s.ticket === token && own(ctx, s);
  const sample = (ctx, s, extra) => {
    if (!s?.meter) return Promise.resolve();
    if (!s.compacting && own(ctx, s)) return meter(s, 'sample', budget(ctx), extra);
    return Promise.resolve();
  };

  // Share only a network result, never a handler's ctx (host revokes SDK proxies after each handler settles).
  function fetchOnce(s) {
    if (s.work) return s.work;
    const ctl = new AbortController();
    s.controller = ctl;
    s.nextRead = Date.now() + 5000;
    const job = readReceipt(s.url, ctl.signal)
      .catch(() => undefined)
      .finally(() => {
        if (s.controller === ctl) {
          s.controller = undefined;
          s.work = undefined;
        }
      });
    s.work = job;
    return job;
  }

  async function read(ctx, s, atEnd = false) {
    if (!s?.url || !own(ctx, s)) return;
    const token = s.ticket;
    let r = await fetchOnce(s);
    if (!active(ctx, s, token)) return;
    // A short response can finish while the headers-time GET still says pending.
    if (atEnd && r?.state === 'pending') {
      r = await fetchOnce(s);
      if (!active(ctx, s, token)) return;
    }
    if (!r) return;
    const obs = r.sample;
    if (s.sample?.used !== obs?.used || s.sample?.size !== obs?.size) s.sample = obs;
  }

  pi.on('session_start', (_e, ctx) => {
    const id = sid(ctx);
    if (!id) return;
    const old = sessions.get(id);
    if (old) forget(old);
    sessions.set(id, { owner, ticket: 0, ended: false, compacting: false, turnAt: 0 });
  });

  pi.on('agent_start', (_e, ctx) => {
    const s = state(ctx);
    if (!s) return;
    s.turnAt = Date.now();
    s.expect = undefined;
    // Keep the last confirmed reading steady while the next turn starts;
    // model switches still drop immediately via current(ctx, s) -> forget(s).
    current(ctx, s);
    s.ended = false;
    s.compacting = false;
  });

  // No payload read, altered or returned; also prevents 0.24.0 idle cache warming from replaying stateful ACP turns.
  pi.on('before_provider_request', (e, ctx) => {
    const s = state(ctx);
    if (!s) return;
    if (!s.turnAt) s.turnAt = Date.now();
    const k = current(ctx, s);
    if (!k) return;
    expectHeaders(s, k, e);
    if (s.ended || s.compacting || !own(ctx, s)) return;
    invalidate(s);
    s.sample = undefined;
  });

  pi.on('after_provider_response', (e, ctx) => {
    const s = state(ctx);
    const k = key(e?.model);
    if (!s || !k) return;
    if (!takeHeaders(s, k, e) || s.ended || ctx.signal?.aborted || s.compacting || current(ctx, s) !== k) return;
    const marked = Number.isInteger(e.response?.status)
      && e.response.status >= 200
      && e.response.status < 300
      && String(header(e.response.headers, 'x-antigravity-acp') ?? '').trim() === '1';
    if (!marked) {
      forget(s);
      return;
    }
    const url = receiptURL(e.model, header(e.response.headers, 'x-antigravity-acp-context-id'));
    invalidate(s);
    s.confirmed = k;
    s.sample = undefined;
    s.savedUrl = undefined;
    s.savedSample = undefined;
    s.url = url || undefined;
    let sent = Promise.resolve();
    if (url) {
      s.meter = {
        id: sid(ctx),
        provider: ctx.model.provider,
        model: ctx.model.id,
        receipt: url.pathname.split('/').at(-1),
        turnAt: s.turnAt || Date.now(),
        revision: 0,
        next: 0,
      };
      sent = sample(ctx, s);
    }
    return Promise.all([sent, read(ctx, s)]).then(() => undefined);
  });

  pi.on('message_update', (_e, ctx) => {
    const s = state(ctx);
    if (!s || s.ended || s.compacting) return;
    if (s.meter && Date.now() >= s.meter.next) void sample(ctx, s);
    if (s.url && !s.work && Date.now() >= s.nextRead) return read(ctx, s);
  });

  const endStep = (e, ctx) => {
    const s = state(ctx);
    if (!s || s.compacting) return;
    if (['aborted', 'error'].includes(e?.message?.stopReason)) {
      s.expect = undefined;
      if (own(ctx, s)) {
        const dropped = meter(s, 'drop');
        invalidate(s);
        s.sample = undefined;
        return dropped;
      }
      return;
    }
    if (!own(ctx, s)) return;
    const sent = sample(ctx, s);
    if (e?.message?.role && e.message.role !== 'assistant') return sent;
    return Promise.all([sent, read(ctx, s, true)]).then(() => undefined);
  };
  pi.on('message_end', endStep);
  pi.on('turn_end', endStep);

  pi.on('tool_execution_end', (_e, ctx) => {
    const s = state(ctx);
    if (!s?.ended && s?.meter) return sample(ctx, s);
  });
  pi.on('agent_settled', (_e, ctx) => {
    const s = state(ctx);
    if (s?.meter) return sample(ctx, s);
  });
  pi.on('session_info_changed', (_e, ctx) => {
    const s = state(ctx);
    if (s) current(ctx, s);
  });
  pi.on('session_before_compact', (_e, ctx) => {
    const s = state(ctx);
    if (!s) return;
    if (own(ctx, s)) {
      s.before = budget(ctx);
      s.savedUrl = s.url;
      s.savedSample = s.sample;
      s.sample = undefined;
    }
    void meter(s, 'compacting');
    s.compacting = true;
    s.expect = undefined;
    invalidate(s);
  });

  pi.on('session_compact', (_e, ctx) => {
    const s = state(ctx);
    if (!s) return;
    s.compacting = false;
    s.expect = undefined;
    s.savedUrl = undefined;
    s.savedSample = undefined;
    if (own(ctx, s)) {
      s.sample = undefined;
      if (s.meter) void meter(s, 'sample', budget(ctx), { afterCompact: true, clearUpstream: true });
    } else {
      void meter(s, 'drop');
    }
  });

  pi.on('session_compact_failed', (_e, ctx) => {
    const s = state(ctx);
    if (!s) return;
    s.compacting = false;
    s.expect = undefined;
    if (own(ctx, s)) {
      if (s.savedUrl !== undefined) s.url = s.savedUrl;
      if (s.savedSample !== undefined) s.sample = s.savedSample;
      s.savedUrl = undefined;
      s.savedSample = undefined;
      if (s.meter) void meter(s, 'sample', budget(ctx), { afterCompact: true });
    } else {
      s.savedUrl = undefined;
      s.savedSample = undefined;
      void meter(s, 'drop');
    }
  });

  pi.on('agent_end', (_e, ctx) => {
    const s = state(ctx);
    if (!s) return;
    s.ended = true;
    s.expect = undefined;
    if (ctx.signal?.aborted) {
      const dropped = meter(s, 'drop');
      invalidate(s);
      s.sample = undefined;
      return dropped;
    }
    return Promise.all([sample(ctx, s), read(ctx, s, true)]).then(() => undefined);
  });

  pi.on('session_shutdown', (_e, ctx) => {
    const s = state(ctx);
    if (s) {
      forget(s);
      sessions.delete(sid(ctx));
    }
  });

  pi.registerCommand?.('acp-context', {
    description: '查看本会话 ACP 实测水位和 PI 压缩预算（只读）',
    handler: async (_args, ctx) => {
      const s = state(ctx);
      if (!own(ctx, s)) {
        ctx.ui?.notify?.('本会话尚无已确认的本机 ACP 请求。');
        return;
      }
      const token = s.ticket;
      await read(ctx, s);
      if (!active(ctx, s, token)) return;
      const b = budget(ctx);
      const o = s.sample;
      const rows = [
        b
          ? `PI 输入预算（宿主估算）：${fmt(b.tokens)} / ${fmt(b.limit)} · ${Math.round((100 * b.tokens) / b.limit)}%`
          : 'PI 输入预算：未报告',
      ];
      if (b?.at === null) rows.push('自动压缩：已关闭');
      else if (b?.at) rows.push(`自动压缩线：${fmt(b.at)}`);
      if (s.before) rows.push(`上次压缩前采样：${fmt(s.before.tokens)} / ${fmt(s.before.limit)}`);
      rows.push(
        o
          ? `上游实测（本请求最近一次 ACP 水位）：${fmt(o.used)}${o.size ? ` / ${fmt(o.size)}` : ''}`
          : '上游实测：本请求尚无可归属的 ACP 水位',
      );
      ctx.ui?.notify?.(rows.join('\n'));
    },
  });
}
