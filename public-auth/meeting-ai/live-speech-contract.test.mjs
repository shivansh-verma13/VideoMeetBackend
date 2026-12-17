import test from "node:test";
import assert from "node:assert/strict";
import {createLiveSpeechContract} from "./live-speech-contract.mjs";
import {createConsentLedger} from "./consent-ledger.mjs";

const alice={id:"alice"}, bob={id:"bob"}, stranger={id:"stranger"};
async function fixture() {
  const db=new Map();
  let clock=100, active=true, hold;
  const ledger=createConsentLedger({
    async findOne({_id}){return structuredClone(db.get(_id)??null);},
    async insertOne(doc){db.set(doc._id,structuredClone(doc));},
    async replaceOne({_id,version},doc){
      if(hold){const pending=hold;hold=null;await pending();}
      if(db.get(_id)?.version!==version)return {modifiedCount:0};
      db.set(_id,structuredClone(doc));return {modifiedCount:1};
    },
  },{now:()=>clock});
  const scope={mode:"live",tenantId:"team",roomId:"room",roster:["alice","bob"],callExpiresAt:13000};
  const epoch=await ledger.setRoom({tenantId:scope.tenantId,roomId:scope.roomId,roster:scope.roster,rosterSequence:1});
  const meeting={roomId:scope.roomId,epoch};
  const principal=user=>({tenantId:scope.tenantId,accountId:user.id});
  const isOwner=id=>scope.roster.includes(id);
  const api=createLiveSpeechContract({enabled:true,ledger,now:()=>clock,
    resolveCallScope:async id=> active&&isOwner(id)?scope:null});
  return {api,meeting,ledger,principal,scope,consent:(user,granted)=>ledger.setConsent(principal(user),{...meeting,granted}),
    advance:n=>{clock=n;}, hangup:()=>{active=false;},
    holdWrite:fn=>{hold=fn;}};
}
const text=meeting=>({...meeting,streamId:"mic",ordinal:0,text:"Synthetic review sentence."});
test("disabled by default; signed-in participants must separately consent to a real call lease",async()=>{
  assert.equal(createLiveSpeechContract(),null);
  const {api,meeting,scope,consent}=await fixture();
  await consent(alice,true);
  assert.equal(await api.lease(alice,meeting),null);
  await consent(bob,true);
  assert.deepEqual(await api.lease(bob,meeting),{...meeting,granted:true,allParticipants:true,expiresAt:5100});
  assert.equal(await api.lease(stranger,meeting),null);
  assert.equal(await api.lease(alice,{...meeting,tenantId:scope.tenantId}),null);
  assert.equal(await api.lease(alice,{...meeting,epoch:"old"}),null);
  scope.mode="fictional";
  assert.equal(await api.lease(bob,meeting),null);
});
test("only active roster gets capped leases and final text acknowledgments",async()=>{
  const {api,meeting,consent,advance,hangup}=await fixture();
  await consent(alice,true);await consent(bob,true);
  advance(12000);
  assert.equal((await api.lease(alice,meeting)).expiresAt,13000);
  const receipt=await api.append(bob,text(meeting));
  assert.equal(receipt.accepted,true);
  assert.deepEqual(await api.append(bob,text(meeting)),receipt);
  assert.equal(await api.append(bob,{...text(meeting),audio:"not allowed"}),null);
  advance(13000);
  assert.equal(await api.lease(alice,meeting),null);
  assert.equal(await api.append(bob,text(meeting)),null);
  advance(12000);hangup();
  assert.equal(await api.lease(alice,meeting),null);
});
test("withdrawal racing an already queued chunk leaves no accessible transcript",async()=>{
  const {api,meeting,consent,ledger,principal,holdWrite}=await fixture();
  await consent(alice,true);await consent(bob,true);
  holdWrite(async()=>{await consent(alice,false);});
  assert.equal(await api.append(bob,text(meeting)),null);
  assert.equal(await ledger.readRevision(principal(bob),{...meeting,revision:1}),null);
  assert.equal(await api.lease(bob,meeting),null);
});

test("verified signaling adapter supplies the real roster, not part of a browser payload",async()=>{
  const {createVerifiedCallConsent}=await import("./verified-call-consent.mjs");
  const {ledger,scope}=await fixture();
  const [caller,callee]=[alice,bob].map(user=>({connected:true,data:{userId:user.id}}));
  const findVerifiedScope=async accountIds=>({mode:"live",tenantId:scope.tenantId,accountIds,callExpiresAt:scope.callExpiresAt});
  const disabled=createVerifiedCallConsent({ledger,now:()=>100,findVerifiedScope});
  await disabled.answered({},caller,callee);
  assert.equal(disabled.resolveLiveCallScope(alice.id),null);
  const bridge=createVerifiedCallConsent({ledger,now:()=>100,allowLiveSpeech:true,findVerifiedScope});
  const call={};
  const {roomId}=await bridge.answered(call,caller,callee);
  const api=createLiveSpeechContract({enabled:true,ledger,now:()=>100,resolveCallScope:bridge.resolveLiveCallScope});
  const {epoch}=await bridge.liveSpeechControl({accountId:alice.id});
  const refs={roomId,epoch};
  assert.equal(await api.lease(alice,refs),null);
  for(const who of [alice,bob])assert.equal((await bridge.liveSpeechControl({accountId:who.id,expected:refs,granted:true})).granted,true);
  assert.equal((await api.lease(alice,refs)).allParticipants,true);
  callee.connected=false;
  assert.equal(await api.lease(alice,refs),null);
  await bridge.ended(call);
  assert.equal(await api.append(alice,text(refs)),null);
});
