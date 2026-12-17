import test from "node:test";
import assert from "node:assert/strict";
import {createConsentLedger} from "./consent-ledger.mjs";
import {createSpeechCitedAnswer} from "./speech-cited-answer.mjs";
import {createVerifiedCallConsent} from "./verified-call-consent.mjs";

test("verified two-party call scopes consent; redial and late callbacks cannot reuse it",async()=>{
 const byId=new Map(); let release, delayed=false;
 const collection={
  async findOne({_id}){return structuredClone(byId.get(_id)??null);},
  async insertOne(d){if(byId.has(d._id))throw Object.assign(Error("exists"),{code:11000});byId.set(d._id,structuredClone(d));},
  async replaceOne({_id,version},d){if(byId.get(_id)?.version!==version)return {modifiedCount:0};
   byId.set(_id,structuredClone(d));return {modifiedCount:1};},
 };
 const bridge=createVerifiedCallConsent({ledger:createConsentLedger(collection),
  findVerifiedScope:async accounts=>{if(delayed)await new Promise(r=>{release=r;});return {tenantId:"fictional",accountIds:accounts};}});
 const host={tenantId:"fictional",accountId:"host"},guest={...host,accountId:"guest"};
 const asSocket=user=>({connected:true,data:{userId:user.accountId}});
 const pair=[asSocket(host),asSocket(guest)];
 const call={},first=await bridge.answered(call,...pair);
 assert.match(first.roomId,/^[0-9a-f-]+$/);
 assert.equal(await bridge.authorize(call,host),false);
 assert.equal(await bridge.setConsent(call,{...host,accountId:"stranger"},true),false);
 await bridge.setConsent(call,host,true);await bridge.setConsent(call,guest,true);
 assert.equal(await bridge.authorize(call,host),true);
 await bridge.setConsent(call,guest,false);
 assert.equal(await bridge.authorize(call,host),false);
 await bridge.ended(call);
 assert.equal(await bridge.read(call,guest,1),null);
 const redial={},second=await bridge.answered(redial,...pair);
 assert.notEqual(first.roomId,second.roomId);
 assert.equal(await bridge.authorize(redial,guest),false);
 delayed=true;
 const pending={},opening=bridge.answered(pending,...pair);
 await bridge.ended(pending);release();
 assert.equal(await opening,null);
 assert.equal(byId.size,2);
});

test("only intentional fictional completion with separate unanimous retention can seal text",async()=>{
 const byId=new Map(); let now=Date.now();
 const ledger=createConsentLedger({
  async findOne({_id}){return structuredClone(byId.get(_id)??null);},
  async insertOne(d){byId.set(d._id,structuredClone(d));},
  async replaceOne({_id,version},d){if(byId.get(_id)?.version!==version)return {modifiedCount:0};
   byId.set(_id,structuredClone(d));return {modifiedCount:1};},
 },{now:()=>now});
 const bridge=createVerifiedCallConsent({ledger,
  findVerifiedScope:async accounts=>({tenantId:"fictional",accountIds:accounts,fictional:true})});
 const host={tenantId:"fictional",accountId:"host"},guest={...host,accountId:"guest"};
 const pair=[host,guest].map(({accountId})=>({connected:true,data:{userId:accountId}}));
 async function prepare({giveGuestApproval = true}={}) {
  const call={};
  const {roomId}=await bridge.answered(call,...pair);
  const {epoch}=await bridge.fictionalControl({accountId:"host"});
  const scope={roomId,epoch};
  assert.equal(await bridge.allowFictionalRecap({accountId:"host",...scope}),false);
  for(const accountId of ["host","guest"]){
   const grant=await bridge.fictionalControl({accountId,expected:scope,granted:true});
   assert.equal(grant.granted,true);
  }
  const written=await ledger.appendSpeech(host,{...scope,streamId:"demo",ordinal:0,text:"Fictional milestone on Friday."});
  assert.equal(await bridge.allowFictionalRecap({accountId:"outsider",...scope}),false);
  assert.equal(await bridge.allowFictionalRecap({accountId:"host",...scope}),true);
  if(giveGuestApproval)assert.equal(await bridge.allowFictionalRecap({accountId:"guest",...scope}),true);
  return {call,scope:{...scope,revision:written.revision}};
 }
 const missing=await prepare({giveGuestApproval:false});
 assert.equal(await bridge.finishFictionalRecap(missing.call),null);
 assert.equal(await ledger.readFinalizedSpeech(host,missing.scope),null);
 const ordinary=await prepare();
 await bridge.ended(ordinary.call);
 assert.equal(await bridge.finishFictionalRecap(ordinary.call),null);
 assert.equal(await ledger.readFinalizedSpeech(host,ordinary.scope),null);
 const approved=await prepare();
 const sealed=await bridge.finishFictionalRecap(approved.call);
 assert.deepEqual(sealed,{...approved.scope,tenantId:"fictional"});
 assert.equal(await bridge.fictionalControl({accountId:"host"}),null);
 assert.equal(await bridge.finishFictionalRecap(approved.call),null);
 assert.equal(await ledger.readRevision(host,sealed),null);
 assert.equal((await ledger.readFinalizedSpeech(guest,sealed)).segments[0].text,"Fictional milestone on Friday.");
 assert.equal(await ledger.readFinalizedSpeech({...host,accountId:"outsider"},sealed),null);
 const compose=createSpeechCitedAnswer(ledger,{finalized:true});
 const recap=await compose(guest,sealed,"When is the fictional milestone?");
 assert.equal(recap.status,"cited_excerpts");
 assert.equal(recap.evidence[0].ref.revision,sealed.revision);
 assert.deepEqual(recap.actions,[]);
 assert.equal(recap.saved,false);
 assert.equal(await ledger.withdrawPostCallRecap(guest,sealed),true);
 assert.equal((await compose(host,sealed,"When is the fictional milestone?")).status,"no_answer");
 assert.equal(await ledger.readFinalizedSpeech(host,sealed),null);
 const expiring=await prepare();
 const expires=await bridge.finishFictionalRecap(expiring.call);
 now+=24*60*60*1000;
 assert.equal(await ledger.readFinalizedSpeech(host,expires),null);
});
