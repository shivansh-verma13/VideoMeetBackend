import test from 'node:test';
import assert from 'node:assert/strict';
import {createReviewedSpeechRoutes} from './reviewed-speech-routes.mjs';
const live={callId:'call-1',roomId:'room-1',epoch:'test-epoch',granted:true,consented:true,revision:2};
function create({onCall=true,admitted=true}={}){
 let history=0;
 const routes=createReviewedSpeechRoutes({observedIngress:()=>true,sessionUser:()=>({id:'fictional-account'}),
   admission:{admit:()=>admitted,canChangeOwnConsent:async()=>true,authorize:async()=>true},
   ledger:{appendSpeech:async()=>{},readRevision:async()=>null,readFinalizedSpeech:async()=>null},
   verifiedCallConsent:{fictionalControl:async()=>onCall?live:null,resolveFictionalBrowserScope:async()=>null,
     readFictionalCaptionFeed:async()=>null,
     withLatestFictionalRecap:async()=>{history++;throw Error('Fictional history adapter unavailable');}},
   reviewedOnly:true});
 return {historyCalls:()=>history,async capabilities(){
  const res={setHeader(){},status(x){this.code=x;return this;},json(x){this.value=x;return this;}};
  await routes.capability({body:{}},res);return res;
 }};
}
test('during an authenticated call, history outage cannot remove caption and recap controls',async()=>{
 const a=create();const x=await a.capabilities();
 assert.equal(a.historyCalls(),0);
 assert.equal(x.code,200);
 assert.equal(x.value.caption.consented,true);
 assert.equal(x.value.during.revision,2);
 assert.equal(x.value.retained,null);
});
test('an outage outside a call fails closed only for retained history',async()=>{
 const a=create({onCall:false});const x=await a.capabilities();
 assert.equal(a.historyCalls(),1);assert.equal(x.code,200);
 assert.equal(x.value.retained,null);assert.equal(x.value.caption,null);
});
test('never shows controls to an unadmitted caller',async()=>{
 const a=create({admitted:false});assert.equal((await a.capabilities()).code,404);
});
