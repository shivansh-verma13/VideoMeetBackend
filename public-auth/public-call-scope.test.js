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

test("only a deliberate hang-up after both approve the exact revision creates a receipt",async()=>{
  for(const scenario of ["keep","later-line","cancel","disconnected","expired","revoke","wrong-version"]){
    let now=100;
    const make=(name,hex)=>({connected:true,b:{userId:name,sessionKey:hex.repeat(64)}});
    const a=make("host","a"),b=make("guest","b");
    const actor=p=>({accountId:p.b.userId,sessionKey:p.b.sessionKey});
    const written=[];
    const scope=createPublicCallScope({getBinding:s=>s.b,isEligible:async()=>true,now:()=>now,
      history:{async persistClosed(receipt){written.push(receipt);}}});
    const call={expiresAt:900};
    scope.opened(call,a,b);
    let {roomId}=await scope.read(actor(a));
    for(const p of [a,b]) await scope.consent(actor(p),{roomId,optedIn:true,consentVersion:0});
    await scope.appendReviewed(actor(a),{roomId,consentVersion:1,clientLineId:"one",text:"Inez owns the gallery QR sign."});
    for(const p of [a,b]){
      const old=await scope.read(actor(p));
      const lease=await scope.keep(actor(p),{roomId,approved:true,keepVersion:old.keepVersion,
        transcriptRevision:scenario==="wrong-version"?2:old.transcriptRevision});
      if(scenario==="wrong-version")assert.equal(lease,null);
    }
    if(scenario==="later-line")await scope.appendReviewed(actor(a),{roomId,consentVersion:1,clientLineId:"two",text:"Hold the draft."});
    if(scenario==="cancel")await scope.keep(actor(b),{roomId,approved:false,transcriptRevision:1,keepVersion:1});
    if(scenario==="expired")now=call.expiresAt;
    if(scenario==="revoke")await scope.consent(actor(b),{roomId,optedIn:false,consentVersion:1});
    await scope.closed(call,scenario==="disconnected"?undefined:"hangup");
    await scope.closed(call,"hangup");
    assert.equal(written.length,scenario==="keep"?1:0);
    if(written.length){
      assert.deepEqual(written[0].segments.map(x=>x.text),["Inez owns the gallery QR sign."]);
      assert.deepEqual(written[0].approvals.map(x=>x.accountId),["host","guest"]);
      assert.ok(written[0].approvals.every(x=>x.epoch===written[0].epoch&&x.revision===1));
    }
  }
});

test("delayed speech from an earlier consent round cannot reappear after renewed consent",async()=>{
  const {a,b,actor,scope,pause}=fixture();
  const {roomId}=await scope.read(actor(a));
  for(const member of [a,b])await scope.consent(actor(member),{roomId,consentVersion:0,optedIn:true});
  const line={roomId,consentVersion:1,clientLineId:"line",text:"Keep the gallery sign."};
  assert.ok(await scope.appendReviewed(actor(a),line));
  assert.deepEqual((await scope.read(actor(a))).sharedLines,(await scope.read(actor(b))).sharedLines);
  assert.equal((await scope.read(actor(b))).sharedLines[0].text,line.text);
  let release;
  pause(new Promise(resolve=>{release=resolve;}));
  const pending=scope.appendReviewed(actor(a),{...line,clientLineId:"delayed"});
  await scope.consent(actor(b),{roomId,consentVersion:1,optedIn:false});
  pause(true);
  assert.deepEqual((await scope.read(actor(a))).sharedLines,[]);
  for(const member of [a,b])await scope.consent(actor(member),{roomId,consentVersion:2,optedIn:true});
  release(true);
  assert.equal(await pending,null);
  assert.equal(await scope.appendReviewed(actor(a),line),null);
  assert.equal(await scope.answer(actor(b),{roomId,consentVersion:1,question:"Gallery sign?"}),null);
  assert.deepEqual((await scope.read(actor(b))).sharedLines,[]);
  assert.ok(await scope.appendReviewed(actor(a),{...line,consentVersion:3}));
});

test("each person learns that the other asked for captions, and only that", async () => {
  const {a,b,actor,scope}=fixture();
  const {roomId,consentVersion}=await scope.read(actor(a));
  await scope.consent(actor(a),{roomId,consentVersion,optedIn:true});
  assert.deepEqual([(await scope.read(actor(a))).peerOptedIn,(await scope.read(actor(b))).peerOptedIn],[false,true]);
  assert.equal((await scope.read(actor(b))).bothOptedIn,false);
  await scope.consent(actor(a),{roomId,consentVersion:1,optedIn:false});
  assert.equal((await scope.read(actor(b))).peerOptedIn,false);
});
