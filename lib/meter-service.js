'use strict';
const {listen}=require('./meter-link');
const {createStore,validId}=require('./meter-store');
function meterService(gw,getActive,dir){
  const store=createStore(r=>gw.meterReceipt(r),Date.now,()=>typeof gw.meterSeq==='function'?gw.meterSeq():null); let closed=false;
  const unsubObs=typeof gw.onMeterObservation==='function'?gw.onMeterObservation((receipt,used,size)=>{if(!closed)store.syncReceipt(receipt,used,size);}):null;
  const link=listen(store.accept,dir,()=>gw.meterOrigin?.());
  return {ready:link.ready,modelChanged(e){if(!closed)store.modelChanged(e);},close(){closed=true;try{unsubObs?.();}catch{}store.clear();link.close();},peekSession(sessionId){
    if(closed||!validId(sessionId))return null;
    return store.read(sessionId);
  },async read(method,args){
    if(closed||method!=='readContextMeter'||Object.keys(args||{}).length!==1||!validId(args?.sessionId))return null;
    const id=args.sessionId;if(!store.read(id))return null;
    try{const active=await getActive();if(closed||active?.sessionId!==id||(active?.activeTurn&&store.fencedAfter(id,active.activeTurn.startedAt)))return null;return store.read(id);}catch{return null;}
  }};
}
module.exports={meterService};
