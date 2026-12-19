'use strict';
// Display-only, ordered by gateway HTTP sequence then by extension revision. No transcript or standard usage.
const { DEFAULT_TTL_MS: TTL, DEFAULT_MAX_ENTRIES: CAP, isValidReceipt } = require('./observations');
const validId = x => typeof x === 'string' && x.length > 0 && x.length <= 256 && x === x.trim() && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(x);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const nonneg = x => Number.isSafeInteger(x) && x >= 0, pos = x => nonneg(x) && x > 0;
const validAutoCompactAt = v => v === undefined || v === null || pos(v);
const validBudget = b => b && nonneg(b.tokens) && pos(b.limit) && validAutoCompactAt(b.autoCompactAt);

// The private IPC listener and gateway both write here. Only send the session id
// to the plugin process's card listener, never the receipt or the observation.
const listeners = new Set();
function onMeterChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function changed(id) {
  for (const fn of listeners) {
    try { fn(id); } catch { /* A UI hint must not affect admission. */ }
  }
}

function parseModelKey(raw) {
  if (raw == null) return { key: null, invalid: false };
  const s = typeof raw === 'string' ? raw.trim() : '', slash = s.indexOf('/');
  const provider = s.slice(0, slash), model = s.slice(slash + 1);
  if (slash <= 0 || !validId(provider) || !validId(model)) return { key: null, invalid: true };
  return { provider, model, key: s, invalid: false };
}
function matchesModel(expected, providerId, modelId) {
  // Desktop custom provider rows use UUIDs; the runtime may use a local alias.
  return expected.model === modelId && (expected.provider === providerId ||
    (UUID_RE.test(expected.provider) && !UUID_RE.test(providerId) && !providerId.startsWith('extension-agent:')));
}

// Carry the originating observation's expiry, not that of a later pending step.
function observation(o, t, previous) {
  if (!o || o.expiresAt <= t || !nonneg(o.used)) return undefined;
  const size = pos(o.size) ? o.size : undefined;
  if (previous?.used === o.used && previous.size === size && previous.expiresAt === o.expiresAt) return previous;
  return { used: o.used, size, expiresAt: o.expiresAt, sampledAt: t };
}

function createStore(lookup, now = Date.now, currentSeq = null) {
  const rows = new Map(), bound = new Map(), fences = new Map(), lastModels = new Map();
  let overflowAt = 0;
  function prune(t) {
    // Historical rows outlive their HTTP credentials. Never renew a binding from a row.
    for (const [k, r] of bound) if (r.expiresAt <= t) bound.delete(k);
    // A displaced request can receive its own credential after the switch.
    // Keep a known model boundary (bounded by CAP) beyond the receipt TTL.
    for (const [k, r] of fences) if (r.key === null && r.at + TTL <= t) fences.delete(k);
  }
  function allowed(sessionId, providerId, modelId, o, turnAt) {
    if (o.createdAt <= overflowAt) return false;
    const fence = fences.get(sessionId);
    if (!fence) return true;
    if (fence.invalid || o.createdAt <= fence.at || (fence.seq !== null && o.seq <= fence.seq)) return false;
    if (turnAt !== undefined && turnAt <= fence.at) return false;
    return fence.key === null || matchesModel(fence, providerId, modelId);
  }
  function modelChanged(event) {
    const id = event?.sessionId;
    if (!validId(id)) return;
    const t = now();
    prune(t);
    const parsed = parseModelKey(event.modelKey);
    const prevKey = lastModels.get(id), row = rows.get(id);
    if (parsed.key !== null) {
      const same = prevKey === parsed.key || (prevKey === undefined && row && matchesModel(parsed, row.providerId, row.modelId));
      if (lastModels.size >= CAP && !lastModels.has(id)) lastModels.delete(lastModels.keys().next().value);
      lastModels.delete(id);
      lastModels.set(id, parsed.key);
      if (same) return; // e.g. thinking-level change only
    } else {
      lastModels.delete(id);
    }
    rows.delete(id);
    if (fences.size >= CAP && !fences.has(id)) {
      // At the cap retire older readings, not the identity check on an old receipt.
      const oldest = fences.keys().next().value;
      overflowAt = Math.max(overflowAt, fences.get(oldest).at);
      fences.delete(oldest);
    }
    const seq = typeof currentSeq === 'function' ? currentSeq() : null;
    fences.delete(id);
    fences.set(id, { ...parsed, at: t, seq: nonneg(seq) ? seq : null });
    changed(id);
  }
  function fencedAfter(id, startedAt) {
    const fence = fences.get(id);
    if (!fence || !pos(startedAt) || startedAt > fence.at) return false;
    // In 0.25 a durable turn can predate a verified post-switch request.
    const r = rows.get(id);
    return !(r?.phase === 'sample' && r.turnAt > fence.at && allowed(id, r.providerId, r.modelId, r, r.turnAt));
  }
  function liveObservation(id, row, t) {
    if (row.suppressReceiptUpstream || row.expiresAt <= t) return undefined;
    const o = lookup(row.receipt);
    if (!o || o.seq !== row.seq || o.createdAt !== row.createdAt || o.expiresAt !== row.expiresAt ||
        !allowed(id, row.providerId, row.modelId, o, row.turnAt)) return undefined;
    return o;
  }
  function syncReceipt(receipt, used, size) {
    const binding = bound.get(receipt), t = now();
    if (!binding || binding.expiresAt <= t || !nonneg(used)) return;
    const id = binding.sessionId, row = rows.get(id);
    if (row?.phase !== 'sample' || row.receipt !== receipt || !liveObservation(id, row, t)) return;
    const next = observation({ used, size, expiresAt: row.expiresAt }, t, row.upstream);
    if (row.upstream === next) return;
    row.upstream = next;
    changed(id);
  }
  function accept(v) {
    if (v?.version !== 1 || !validId(v.sessionId) || !validId(v.providerId) || !validId(v.modelId) ||
        !isValidReceipt(v.receipt) || !pos(v.revision) || !['sample', 'compacting', 'drop'].includes(v.phase)) return false;
    const t = now(), id = v.sessionId, key = v.receipt;
    prune(t);
    if (v.turnAt !== undefined && (!pos(v.turnAt) || v.turnAt > t + 2000)) return false;
    if (!pos(v.sampledAt) || v.sampledAt > t + 2000) return false;
    const last = rows.get(id), binding = bound.get(key);
    const owner = JSON.stringify([id, v.providerId, v.modelId]);
    if (binding && binding.owner !== owner) return false;
    const sameModel = last && last.providerId === v.providerId && last.modelId === v.modelId;
    const sameReceipt = sameModel && last.receipt === key && last.turnAt === v.turnAt;
    const terminal = v.phase === 'sample' && v.afterCompact === true;
    const success = terminal && v.clearUpstream === true;

    // A compact hook may transition ONLY the exact previously admitted display
    // row after expiry. No lookup, new binding, or upstream write on that path.
    const historical = sameReceipt && last.expiresAt <= t && (v.phase === 'compacting' || terminal);
    const o = historical ? last : lookup(key);
    if (!o || !pos(o.seq) || !pos(o.createdAt) || !pos(o.expiresAt) || (!historical && o.expiresAt <= t) ||
        v.sampledAt < o.createdAt - 2000 || (historical && v.sampledAt < last.sampledAt) ||
        !allowed(id, v.providerId, v.modelId, o, v.turnAt)) return false;
    if (last && o.seq < last.seq) return false;
    if (last && o.seq === last.seq) {
      if (!sameReceipt || v.revision <= last.revision || last.phase === 'drop') return false;
      if (last.phase === 'compacting' && v.phase === 'sample' && !terminal) return false;
    }
    if (!historical && !binding && bound.size >= CAP) {
      for (const k of bound.keys()) if (!lookup(k)) bound.delete(k);
      if (bound.size >= CAP) return false;
    }
    if (!last && rows.size >= CAP) {
      const oldest = rows.keys().next().value;
      rows.delete(oldest);
      changed(oldest);
    }
    if (!historical) bound.set(key, { owner, sessionId: id, expiresAt: o.expiresAt });

    let row;
    if (sameReceipt && (v.phase === 'compacting' || (terminal && !success))) {
      // Hide while compacting, then restore the original values AND ages on failure.
      row = { ...last, phase: v.phase, revision: v.revision };
    } else {
      const suppressReceiptUpstream = v.clearUpstream === true || (sameReceipt && last.suppressReceiptUpstream);
      row = {
        providerId: v.providerId, modelId: v.modelId, receipt: key, seq: o.seq, createdAt: o.createdAt,
        expiresAt: o.expiresAt, turnAt: v.turnAt, revision: v.revision, phase: v.phase, sampledAt: v.sampledAt,
        suppressReceiptUpstream,
      };
      if (v.phase === 'sample' && validBudget(v.budget)) {
        const { tokens, limit, autoCompactAt } = v.budget;
        row.budget = { tokens, limit, ...(autoCompactAt !== undefined ? { autoCompactAt } : {}) };
      }
      if (success) {
        const before = nonneg(v.beforeTokens) ? v.beforeTokens : sameModel ? last.budget?.tokens : undefined;
        row.compaction = { before, after: row.budget?.tokens, sampledAt: v.sampledAt, source: 'session_compact' };
      } else if (sameModel && v.phase !== 'drop') {
        row.compaction = last.compaction;
      }
      if (v.phase === 'sample' && !suppressReceiptUpstream) {
        row.upstream = observation(o, t, sameReceipt ? last.upstream : undefined);
        if (!row.upstream && sameModel && last.phase === 'sample' && !last.suppressReceiptUpstream) {
          const prev = !sameReceipt && liveObservation(id, last, t);
          row.upstream = observation(prev, t, last.upstream) || (last.upstream?.expiresAt > t ? last.upstream : undefined);
        }
      }
    }
    rows.delete(id);
    rows.set(id, row);
    changed(id);
    return true;
  }
  function read(id) {
    const t = now();
    prune(t);
    const r = rows.get(id);
    // session_before_compact alone is not proof of success: another extension may veto it silently.
    if (r?.phase !== 'sample' || !allowed(id, r.providerId, r.modelId, r, r.turnAt)) return null;
    r.upstream = observation(liveObservation(id, r, t), t, r.upstream) || r.upstream;
    const u = r.upstream;
    return {
      version: 1, sessionId: id, providerId: r.providerId, modelId: r.modelId, phase: 'sample',
      sampledAt: r.sampledAt, expiresAt: r.expiresAt,
      ...(r.budget ? { budget: { ...r.budget }, budgetStale: r.sampledAt + TTL <= t } : {}),
      ...(r.compaction ? { compaction: { ...r.compaction } } : {}),
      ...(u ? {
        upstream: { used: u.used, ...(u.size ? { size: u.size } : {}) },
        upstreamSampledAt: u.sampledAt, upstreamExpiresAt: u.expiresAt, upstreamStale: u.expiresAt <= t,
      } : {}),
    };
  }
  return { accept, read, syncReceipt, modelChanged, fencedAfter, clear() {
    rows.clear(); bound.clear(); fences.clear(); lastModels.clear(); overflowAt = 0;
  } };
}
module.exports = { createStore, validId, onMeterChange };
