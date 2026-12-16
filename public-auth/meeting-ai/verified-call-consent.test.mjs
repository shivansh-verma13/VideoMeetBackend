import test from "node:test";
import assert from "node:assert/strict";
import {createConsentLedger} from "./consent-ledger.mjs";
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
