'use strict';
const {test}=require('node:test'),a=require('node:assert/strict'),p=require('node:path'),fs=require('node:fs'),os=require('node:os'),crypto=require('node:crypto'),net=require('node:net');
const {createStore}=require('../lib/meter-store'),{meterService}=require('../lib/meter-service'),{publisher}=require('../lib/meter-link');const t0=Date.now(),A='1'.repeat(32),B='2'.repeat(32);const src=new Map([[A,{seq:1,createdAt:t0,expiresAt:t0+600000,used:111,size:1024}],[B,{seq:2,createdAt:t0,expiresAt:t0+600000,used:null,size:null}]]);
const msg=(r=A,rev=1,extra={})=>({version:1,sessionId:'pi-one',providerId:'local-abcd',modelId:'test-model',receipt:r,revision:rev,sampledAt:t0,phase:'sample',budget:{tokens:130,limit:100},...extra});
const wait=ms=>new Promise(r=>setTimeout(r,ms));async function poll(fn){for(let i=0;i<90;i++){const x=await fn();if(x)return x;await wait(12);}a.fail('expected condition');}
test('receipt ownership, newer HTTP steps, deterministic same-step order, explicit zero/missing size, TTL keeps display row while blocking expired writes',()=>{let now=t0;const map=new Map(src),s=createStore(r=>map.get(r),()=>now);a.equal(s.accept(msg()),true);a.deepEqual(s.read('pi-one').upstream,{used:111,size:1024});a.equal(s.accept(msg(A,2,{sessionId:'pi-two'})),false);a.equal(s.accept(msg(B)),true);a.deepEqual(s.read('pi-one').upstream,{used:111,size:1024});a.equal(s.accept(msg(A,999)),false);map.set(B,{...map.get(B),used:0});a.deepEqual(s.read('pi-one').upstream,{used:0});a.equal(s.accept(msg(B,3,{budget:{tokens:0,limit:4}})),true);a.equal(s.accept(msg(B,2)),false);a.equal(s.read('pi-one').budget.tokens,0);now=t0+600000;a.equal(s.read('pi-one').budget.tokens,0);a.deepEqual(s.read('pi-one').upstream,{used:0});a.equal(s.accept(msg(B,4)),false);});
test('compaction starts by hiding, including veto without a terminal hook; a tombstone rejects late samples',()=>{const s=createStore(r=>src.get(r),()=>t0);s.accept(msg());a.equal(s.accept(msg(A,2,{phase:'compacting'})),true);a.equal(s.read('pi-one'),null);a.equal(s.accept(msg(A,3)),false);s.accept(msg(A,4,{phase:'drop'}));a.equal(s.read('pi-one'),null);a.equal(s.accept(msg(A,5)),false);s.accept(msg(B,1));a.equal(s.read('pi-one').budget.tokens,130);});
test('malformed/missing identity or source is not rendered; invalid/unknown budget is not zero',()=>{const s=createStore(r=>src.get(r),()=>t0);for(const bad of [{providerId:''},{sessionId:'\n'},{modelId:'X'.repeat(257)},{sampledAt:t0+10000},{revision:.5},{receipt:'0'.repeat(32)},{phase:'error'}])a.equal(s.accept(msg(A,1,bad)),false);a.equal(s.read('pi-one'),null);a.equal(s.accept(msg(A,1,{budget:{tokens:-1,limit:44}})),true);a.equal(s.read('pi-one').budget,undefined);});
test('local channel validates its own gateway, selection, auth, closed service, and does not cache bootstrap across restart',async()=>{const d=fs.mkdtempSync(p.join(os.tmpdir(),'pi-meter-check-'));let active='pi-one',delayed,reads=0;const gw={meterReceipt:r=>src.get(r)},start=()=>meterService(gw,()=>{reads++;return delayed||Promise.resolve({sessionId:active});},d),pub=publisher(d),rd=s=>s.read('readContextMeter',{sessionId:'pi-one'});let service=start();try{a.ok(await service.ready);pub(msg('0'.repeat(32)));await wait(40);a.equal(await rd(service),null);a.equal(reads,0);pub(msg());a.equal((await poll(()=>rd(service))).budget.tokens,130);active='school';a.equal(await rd(service),null);active='pi-one';a.equal(await service.read('x',{sessionId:'pi-one'}),null);a.equal(await service.read('readContextMeter',{sessionId:'pi-one',receipt:A}),null);
const k=fs.readFileSync(p.join(d,'channel'),'utf8'),stem='pam-'+crypto.createHash('sha256').update('socket\0'+k).digest('hex').slice(0,32),address=process.platform==='win32'?'\\\\.\\pipe\\'+stem:p.join(d,stem+'.sock');for(const bytes of [Buffer.from(JSON.stringify(msg(A,9,{phase:'drop'}))),Buffer.alloc(4600,1)])await new Promise(res=>{const s=net.createConnection(address,()=>s.end(bytes));s.on('error',()=>{});s.on('close',res);});a.equal((await rd(service)).budget.tokens,130);
let go;delayed=new Promise(r=>go=r);const result=rd(service);service.close();go({sessionId:'pi-one'});a.equal(await result,null);delayed=null;service=start();a.ok(await service.ready);pub(msg(B,1));a.equal((await poll(()=>rd(service))).upstream,undefined);pub(msg(B,2,{phase:'drop'}));await poll(async()=>(await rd(service))===null);a.equal(fs.readdirSync(d).filter(n=>n==='channel').length,1);a.equal(fs.readFileSync(p.join(d,'channel'),'utf8').length,64);
}finally{service.close();await wait(30);fs.rmSync(d,{recursive:true,force:true});}});
test('stock modelChanged invalidates issued receipts including delayed first samples, other sessions untouched',()=>{let t=t0;const m=new Map(src),s=createStore(r=>m.get(r),()=>t);s.accept(msg());t+=10;s.modelChanged({sessionId:'pi-one',modelKey:'school/new'});a.equal(s.read('pi-one'),null);a.equal(s.accept(msg(A,99)),false);a.equal(s.accept(msg(B,1,{providerId:'school',modelId:'new'})),false);t+=10;m.set(B,{...m.get(B),createdAt:t});a.equal(s.accept(msg(B,1,{sampledAt:t})),false);a.equal(s.accept(msg(B,1,{sampledAt:t,providerId:'school',modelId:'new'})),true);a.equal(s.read('pi-one').expiresAt,m.get(B).expiresAt);s.modelChanged({sessionId:'other',modelKey:null});a.equal(s.read('pi-one').modelId,'new');});
test('oldest gateway evictions do not wedge the bounded owner registry',()=>{const db=require('../lib/observations').createObservationStore({now:()=>t0});const s=createStore(r=>db.inspect(r),()=>t0);for(let i=1;i<=515;i++){const {receipt}=db.issue();a.equal(s.accept(msg(receipt,1,{budget:{tokens:i,limit:1000}})),true);}a.equal(db.size(),512);a.equal(s.read('pi-one').budget.tokens,515);});
test('custom endpoint UUID modelChanged clears old sample, blocks pre-switch turn, and immediately accepts post-switch custom sample',async()=>{
  let now=t0,seq=2;const C='3'.repeat(32),D='4'.repeat(32);const m=new Map(src);
  const s=createStore(r=>m.get(r),()=>now,()=>seq);
  // Model A (custom runtime provider, host UUID row A)
  a.equal(s.accept(msg(A,1,{providerId:'custom',modelId:'model-a',turnAt:now-20})),true);
  a.equal(s.read('pi-one').modelId,'model-a');
  // Host emits session:modelChanged with row UUID + model-b
  now+=50;s.modelChanged({sessionId:'pi-one',modelKey:'7b9e41d0-1111-4222-8333-444455556666/model-b'});
  a.equal(s.read('pi-one'),null);
  // Late receipt from a turn that started BEFORE modelChanged (even if receipt issued after fence): rejected
  const fenceAt=now;now+=20;seq=3;m.set(C,{seq:3,createdAt:now,expiresAt:now+600000,used:999,size:1024});
  a.equal(s.accept(msg(C,1,{providerId:'custom',modelId:'model-b',sampledAt:now,turnAt:fenceAt})),false);
  a.equal(s.fencedAfter('pi-one',fenceAt),true);
  // New turn started AFTER modelChanged on custom provider row B: accepted immediately without waiting 10min TTL
  now+=20;seq=4;m.set(D,{seq:4,createdAt:now,expiresAt:now+600000,used:640,size:1048576});
  a.equal(s.fencedAfter('pi-one',now),false);
  a.equal(s.accept(msg(D,1,{providerId:'custom',modelId:'model-b',sampledAt:now,turnAt:now,budget:{tokens:630,limit:1000}})),true);
  a.deepEqual(s.read('pi-one').upstream,{used:640,size:1048576});
  // extension-agent provider prefix remains strictly enforced
  now+=10;s.modelChanged({sessionId:'pi-one',modelKey:'extension-agent:demo/model-b'});
  now+=10;seq=5;const E='5'.repeat(32);m.set(E,{seq:5,createdAt:now,expiresAt:now+600000,used:700,size:1024});
  a.equal(s.accept(msg(E,1,{providerId:'custom',modelId:'model-b',sampledAt:now,turnAt:now})),false);
  a.equal(s.accept(msg(E,1,{providerId:'extension-agent:demo',modelId:'model-b',sampledAt:now,turnAt:now})),true);
});
test('0.24.0 autoCompactAt passthrough/validation and meterService.peekSession',async()=>{
  const s=createStore(r=>src.get(r),()=>t0);
  a.equal(s.accept(msg(A,1,{budget:{tokens:120,limit:1000,autoCompactAt:850}})),true);
  a.deepEqual(s.read('pi-one').budget,{tokens:120,limit:1000,autoCompactAt:850});
  a.equal(s.accept(msg(A,2,{budget:{tokens:125,limit:1000,autoCompactAt:null}})),true);
  a.deepEqual(s.read('pi-one').budget,{tokens:125,limit:1000,autoCompactAt:null});
  // invalid autoCompactAt drops budget instead of failing or corrupting the field
  a.equal(s.accept(msg(A,3,{budget:{tokens:130,limit:1000,autoCompactAt:0}})),true);
  a.equal(s.read('pi-one').budget,undefined);
  a.equal(s.accept(msg(A,4,{budget:{tokens:130,limit:1000,autoCompactAt:-5}})),true);
  a.equal(s.read('pi-one').budget,undefined);

  const d=fs.mkdtempSync(p.join(os.tmpdir(),'pi-meter-peek-'));
  const gw={meterReceipt:r=>src.get(r)};
  const svc=meterService(gw,()=>Promise.resolve({sessionId:'other'}),d);
  const pub=publisher(d);
  try{
    a.ok(await svc.ready);
    pub(msg(A,1,{budget:{tokens:400,limit:2000,autoCompactAt:1600}}));
    const sample=await poll(()=>svc.peekSession('pi-one'));
    a.deepEqual(sample.budget,{tokens:400,limit:2000,autoCompactAt:1600});
    a.equal(svc.peekSession(''),null);
    a.equal(svc.peekSession('unknown-session'),null);
  }finally{
    svc.close();
    a.equal(svc.peekSession('pi-one'),null);
    await wait(30);
    fs.rmSync(d,{recursive:true,force:true});
  }
});
test('v2.5.2: thinking-level modelChanged preserves snapshot, syncReceipt survives TTL, post-compact resample & failure recovery',async()=>{
  let now=t0,seq=2;
  const C='3'.repeat(32);
  const m=new Map([
    [A,{seq:1,createdAt:t0,expiresAt:t0+600000,used:null,size:null}],
    [B,{seq:2,createdAt:t0+5,expiresAt:t0+600005,used:null,size:null}],
  ]);
  const s=createStore(r=>m.get(r),()=>now,()=>seq);
  // Accept before usage_update arrives, then gateway pushes syncReceipt; snapshot survives >10m TTL even without an earlier read()
  a.equal(s.accept(msg(A,1,{providerId:'custom',modelId:'gemini-3-pro',budget:{tokens:1200,limit:200000,autoCompactAt:180000}})),true);
  s.syncReceipt(A,42000,1048576);
  // Same-model thinking-level change (UUID provider row) must NOT clear snapshot or set fence
  now+=50;
  s.modelChanged({sessionId:'pi-one',modelKey:'7b9e41d0-1111-4222-8333-444455556666/gemini-3-pro'});
  a.equal(s.fencedAfter('pi-one',now),false);
  // Advance past 10-min HTTP receipt TTL without having read earlier: confirmed budget & synced upstream remain visible
  now=t0+700000;
  const afterTtl=s.read('pi-one');
  a.ok(afterTtl);
  a.equal(afterTtl.budget.tokens,1200);
  a.deepEqual(afterTtl.upstream,{used:42000,size:1048576});

  // Compaction lifecycle: failed compaction restores both budget and upstream; successful compaction resamples fresh budget & suppresses stale upstream until next receipt
  now=t0+100;seq=3;
  m.set(C,{seq:3,createdAt:now,expiresAt:now+600000,used:55000,size:1048576});
  a.equal(s.accept(msg(C,1,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,budget:{tokens:190000,limit:200000,autoCompactAt:180000}})),true);
  a.deepEqual(s.read('pi-one').upstream,{used:55000,size:1048576});
  // Compaction starts -> hidden during compacting; ordinary sample rejected
  a.equal(s.accept(msg(C,2,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,phase:'compacting'})),true);
  a.equal(s.read('pi-one'),null);
  a.equal(s.accept(msg(C,3,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,phase:'sample'})),false);
  // Compaction failed -> afterCompact without clearUpstream restores budget & upstream
  a.equal(s.accept(msg(C,4,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,phase:'sample',afterCompact:true,budget:{tokens:190000,limit:200000,autoCompactAt:180000}})),true);
  a.equal(s.read('pi-one').budget.tokens,190000);
  a.deepEqual(s.read('pi-one').upstream,{used:55000,size:1048576});
  // Compaction succeeds -> afterCompact + clearUpstream shows fresh post-compact budget and suppresses stale receipt upstream
  a.equal(s.accept(msg(C,5,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,phase:'compacting'})),true);
  a.equal(s.accept(msg(C,6,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,phase:'sample',afterCompact:true,clearUpstream:true,budget:{tokens:32000,limit:200000,autoCompactAt:180000}})),true);
  a.equal(s.read('pi-one').budget.tokens,32000);
  a.equal(s.read('pi-one').upstream,undefined);
  // Subsequent same-receipt sample (e.g. agent_settled) and syncReceipt must not resurrect pre-compact upstream
  s.syncReceipt(C,55000,1048576);
  a.equal(s.accept(msg(C,7,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,phase:'sample',budget:{tokens:32100,limit:200000,autoCompactAt:180000}})),true);
  a.equal(s.read('pi-one').budget.tokens,32100);
  a.equal(s.read('pi-one').upstream,undefined);

  // meterService onMeterObservation + publisher() happens-before Promise barrier
  const d=fs.mkdtempSync(p.join(os.tmpdir(),'pi-meter-sync-'));
  let obsCb=null;
  const gw={meterReceipt:r=>m.get(r),meterSeq:()=>seq,onMeterObservation:fn=>{obsCb=fn;return()=>{obsCb=null;};}};
  const svc=meterService(gw,()=>Promise.resolve({sessionId:'pi-one'}),d);
  const pub=publisher(d);
  try{
    a.ok(await svc.ready);
    const D='4'.repeat(32);
    m.set(D,{seq:4,createdAt:now,expiresAt:now+600000,used:null,size:null});
    await pub(msg(D,1,{providerId:'custom',modelId:'gemini-3-pro',sampledAt:now,budget:{tokens:33000,limit:200000}}));
    // Immediately readable with zero polling because publisher() resolves strictly after receive()
    a.equal(svc.peekSession('pi-one').budget.tokens,33000);
    a.equal(svc.peekSession('pi-one').upstream,undefined);
    obsCb(D,77777,1048576);
    a.deepEqual(svc.peekSession('pi-one').upstream,{used:77777,size:1048576});
  }finally{
    svc.close();
    a.equal(obsCb,null);
    await wait(30);
    fs.rmSync(d,{recursive:true,force:true});
  }
});

test('request-boundary model switch keeps independent provider, model, time and sequence fences', () => {
  let now = t0;
  const db = new Map(src);
  const s = createStore(key => db.get(key), () => now, () => 2);
  a.ok(s.accept(msg(A, 1, { turnAt: t0 })));
  now += 20;
  const fence = now;
  s.modelChanged({ sessionId: 'pi-one', modelKey: 'next/test-model' });
  now += 20;
  const fresh = { seq: 3, createdAt: now, expiresAt: now + 600000, used: 222 };
  const send = extra => s.accept(msg(B, 1, { providerId: 'next', turnAt: now, sampledAt: now, ...extra }));
  for (const stale of [{ seq: 2 }, { createdAt: fence }]) {
    db.set(B, { ...fresh, ...stale });
    a.equal(send({}), false);
  }
  db.set(B, fresh);
  for (const stale of [{ turnAt: fence }, { providerId: 'local-abcd' }, { modelId: 'old' }]) {
    a.equal(send(stale), false);
  }
  a.equal(s.read('pi-one'), null);
  a.ok(send({}));
  a.equal(s.fencedAfter('pi-one', t0), false, 'admitted request can belong to the original turn');
  s.syncReceipt(A, 777, 1000);
  a.equal(s.accept(msg(A, 9, { afterCompact: true, clearUpstream: true })), false);
  a.equal(s.read('pi-one').upstream.used, 222);
  // The old provider can issue a late retry whose own credential is still
  // live when the modelChanged event is already more than ten minutes old.
  const late = '3'.repeat(32);
  db.set(late, { ...fresh, seq: 4, used: 333 });
  now = fence + 600001;
  a.equal(s.accept(msg(late, 1, { sampledAt: now, turnAt: fresh.createdAt })), false);
  a.equal(s.read('pi-one').upstream.used, 222);
});

test('expired receipt permits only ordered compact transitions on the same admitted row', () => {
  let now = t0;
  const db = new Map(src);
  const s = createStore(key => db.get(key), () => now);
  const send = (rev, extra) => s.accept(msg(A, rev, { sampledAt: now, turnAt: t0, ...extra }));
  const success = { afterCompact: true, clearUpstream: true, budget: { tokens: 200, limit: 10000, autoCompactAt: 8132 } };
  a.ok(send(1, { budget: { tokens: 9000, limit: 10000 } }));
  now += 600001;
  // No intervening read/prune. A late gateway callback must not write a new watermark.
  db.set(A, { ...db.get(A), used: 555 });
  s.syncReceipt(A, 666);
  const stale = s.read('pi-one');
  a.equal(stale.upstream.used, 111);
  a.ok(stale.upstreamStale && stale.budgetStale);
  a.equal(send(2, {}), false);
  for (const mismatch of [{ sessionId: 'pi-two' }, { providerId: 'bad' }, { modelId: 'bad' }, { receipt: B }, { turnAt: now }]) {
    a.equal(send(2, { ...success, ...mismatch }), false);
  }
  a.ok(send(2, { phase: 'compacting' }));
  a.equal(s.read('pi-one'), null);
  db.clear(); // real gateway lookup returns null after expiry
  a.equal(send(2, success), false);
  a.ok(send(3, { afterCompact: true }));
  a.deepEqual(s.read('pi-one'), stale, 'failure does not make the saved sample young again');
  a.ok(send(4, { phase: 'compacting' }));
  a.ok(send(5, success));
  const after = s.read('pi-one');
  a.equal(after.upstream, undefined);
  a.deepEqual(after.budget, success.budget);
  a.equal(after.budgetStale, false);
  a.deepEqual(after.compaction, { before: 9000, after: 200, sampledAt: now, source: 'session_compact' });
  a.equal(send(6, {}), false);
  s.syncReceipt(A, 888);
  a.deepEqual(s.read('pi-one'), after);
  s.modelChanged({ sessionId: 'pi-one', modelKey: 'next/other' });
  a.equal(send(7, success), false);
  a.equal(s.read('pi-one'), null);
});

test('a later pending request does not renew the previous upstream expiry', () => {
  let now = t0;
  const db = new Map(src);
  const s = createStore(key => db.get(key), () => now);
  a.ok(s.accept(msg()));
  now += 590000;
  db.set(B, { ...db.get(B), createdAt: now, expiresAt: now + 600000 });
  a.ok(s.accept(msg(B, 1, { sampledAt: now })));
  a.equal(s.read('pi-one').upstreamStale, false);
  now += 10001;
  const row = s.read('pi-one');
  a.equal(row.upstreamStale, true);
  a.equal(row.upstreamSampledAt, t0);
  a.equal(row.budgetStale, false);
});

test('refreshContextCard follows committed changes, uses the PI session, and safely skips missing or rejected host APIs', async (t) => {
  const { createCardHints } = require('../main')._internals;
  const s = createStore(key => src.get(key), () => t0);
  const calls = [], card = 'antigravity-acp-status';
  let active = 'visible', reads = 0;
  const host = { ui: {}, session: { getActive() { reads++; return { sessionId: active }; } } };
  const hints = createCardHints(host);
  t.after(() => hints.dispose());
  a.ok(s.accept(msg(B, 1)));
  await hints.gatewayChanged();
  a.equal(reads, 0, '0.24 has no refresh API');
  host.ui.refreshContextCard = (...args) => calls.push(args);
  a.ok(s.accept(msg(B, 2)));
  s.syncReceipt(B, 42);
  s.syncReceipt(B, 42); // duplicate observation
  a.equal(s.accept(msg(B, 2)), false);
  a.ok(s.accept(msg(B, 3, { phase: 'compacting' })));
  a.ok(s.accept(msg(B, 4, { afterCompact: true })));
  a.ok(s.accept(msg(B, 5, { phase: 'compacting' })));
  a.ok(s.accept(msg(B, 6, { afterCompact: true, clearUpstream: true })));
  s.modelChanged({ sessionId: 'pi-one', modelKey: 'other/model' });
  a.ok(s.accept(msg(A, 1, { sessionId: 'pi-two' })));
  await poll(() => calls.length >= 2);
  a.deepEqual(calls, [[card, 'pi-one'], [card, 'pi-two']], 'one refresh per session per burst');
  s.modelChanged({ sessionId: 'pi-two', modelKey: 'another/model' });
  await poll(() => calls.length === 3);
  a.deepEqual(calls.at(-1), [card, 'pi-two'], 'later changes still refresh');
  await hints.gatewayChanged();
  a.deepEqual(calls.at(-1), [card, 'visible']);
  for (active of ['', '   ', 'bad\nid', 42, null]) await hints.gatewayChanged();
  a.equal(calls.length, 4);
  active = 'visible';
  host.ui.refreshContextCard = () => { throw Error('scope mismatch'); };
  await hints.gatewayChanged();
  host.ui.refreshContextCard = async () => { throw Error('not selected'); };
  s.modelChanged({ sessionId: 'pi-one', modelKey: 'another/model' });
  await hints.gatewayChanged();
  hints.dispose();
  host.ui.refreshContextCard = (...args) => calls.push(args);
  s.modelChanged({ sessionId: 'pi-one', modelKey: null });
  await wait(250);
  a.equal(calls.length, 4, 'dispose cancels pending hints');
});

test('card distinguishes an expired ACP reading from a freshly compacted PI budget in both locales', (t) => {
  const main = require('../main'), internals = main._internals;
  const prev = internals.config, home = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = p.join(os.tmpdir(), 'pi-meter-no-auth');
  internals.setConfig({ bin: '' });
  t.after(() => {
    internals.setContextMeter(null);
    internals.setConfig(prev);
    if (home === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = home;
  });
  let now = t0;
  t.mock.method(Date, 'now', () => now);
  const s = createStore(key => src.get(key), Date.now);
  internals.setContextMeter({ peekSession: s.read });
  const rows = locale => main.onContextCardItems({ id: 'antigravity-acp-status', sessionId: 'pi-one', locale });
  const modelId = '界'.repeat(256);
  a.ok(s.accept(msg(A, 1, { modelId, budget: { tokens: 9000, limit: 10000, autoCompactAt: 8123 } })));
  now += 600001;
  for (const locale of ['zh-CN', 'en']) {
    for (const id of ['acp-upstream', 'pi-budget']) {
      const row = rows(locale).find(r => r.id === id);
      a.match(row.title, locale === 'en' ? /Expired/ : /已过期/);
      a.equal(row.status, 'idle');
      a.match(row.detail, locale === 'en' ? /Last sample/ : /上次采样/);
    }
  }
  // The publisher can coalesce the intermediate 'compacting' revision.
  a.ok(s.accept(msg(A, 3, { modelId, sampledAt: now, afterCompact: true, clearUpstream: true,
    budget: { tokens: 200, limit: 10000, autoCompactAt: 8123 } })));
  const compacted = rows('zh-CN');
  a.ok(!compacted.some(r => r.id === 'acp-upstream'));
  const budget = compacted.find(r => r.id === 'pi-budget');
  a.doesNotMatch(budget.title, /已过期/);
  a.match(budget.detail, /自动压缩线 8,123.*9,000 → 200/);
  for (const r of [...compacted, ...rows('en')]) {
    a.ok(Buffer.byteLength(r.title) <= 256 && Buffer.byteLength(r.detail || '') <= 1024);
    a.ok(Object.keys(r).every(k => ['id', 'title', 'detail', 'status', 'onSelect'].includes(k)));
  }
});
