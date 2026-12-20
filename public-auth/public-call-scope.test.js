import assert from "node:assert/strict";
import test from "node:test";
import {createPublicCallScope} from "./meeting-ai/public-call-scope.mjs";

function fixture(){
  let now=100, block;
  const a={connected:true, binding:{userId:"host",sessionKey:"a".repeat(64)}};
  const b={connected:true, binding:{userId:"guest",sessionKey:"b".repeat(64)}};
  const actor=p=>({accountId:p.binding.userId,sessionKey:p.binding.sessionKey});
  const scope=createPublicCallScope({getBinding:p=>p.binding, isEligible:()=>block??true, now:()=>now});
  const call={expiresAt:1000};
  scope.opened(call,a,b);
  return {a,b,actor,scope,call, advance:x=>{now=x;},pause:p=>{block=p;}};
}
test("withdrawal fences a pending opt-in and does not depend on peer revalidation",async()=>{
  const {a,b,actor,scope,pause}=fixture();
  const {roomId,consentVersion}=await scope.read(actor(a));
  let release;
  pause(new Promise(r=>{release=r;}));
  const pending=scope.consent(actor(a),{roomId,consentVersion,optedIn:true});
  assert.equal((await scope.consent(actor(a),{roomId,consentVersion,optedIn:false})).optedIn,false);
  release(true);
  assert.equal(await pending,null);
  assert.equal(await scope.authorize(actor(b),roomId),null);
});
test("in-flight authorization can't survive end, disconnect, or shared expiry",async()=>{
  for(const cause of ["hangup","disconnect","expiry"]){
    const {a,b,actor,scope,pause,advance,call}=fixture();
    const {roomId,consentVersion}=await scope.read(actor(a));
    for(const p of [a,b])await scope.consent(actor(p),{roomId,consentVersion,optedIn:true});
    const fence=await scope.authorize(actor(a),roomId);
    let release;
    pause(new Promise(r=>{release=r;}));
    const pending=scope.authorize(actor(a),roomId);
    if(cause==="hangup")scope.closed(call);
    if(cause==="disconnect")b.connected=false;
    if(cause==="expiry")advance(call.expiresAt);
    assert.equal(fence.current(),false);
    release(true);
    assert.equal(await pending,null);
  }
});
test("a missing ticket binding or a single account never opens an AI room",async()=>{
  for(const binding of [null,{userId:"host",sessionKey:"b".repeat(64)}]){
    const {a,b,actor,scope,call}=fixture();
    scope.closed(call);
    b.binding=binding;
    scope.opened(call,a,b);
    assert.equal(await scope.read(actor(a)),null);
  }
});
