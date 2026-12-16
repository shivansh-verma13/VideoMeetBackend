import test from "node:test";
import assert from "node:assert/strict";
import {createStagedHybridRetrieval} from "./staged-hybrid-retrieval.mjs";
const p={tenantId:"fixture",accountId:"alice"};
const q={meetingIds:["meeting","other"],query:"What did we decide?"};
const hit=(segmentId,meetingId="meeting")=>({score:.9,ref:{type:"meetingSegment",meetingId,generation:"g1",revision:1,segmentId},text:"Untrusted candidate text"});
const decide=(principal,meetingId)=>principal.tenantId==="fixture"&&principal.accountId==="alice"&&meetingId==="meeting";
const cite=async(principal,ref)=>decide(principal,ref.meetingId)&&ref.segmentId!=="revoked"?{segmentId:ref.segmentId,text:"Fictional excerpt"}:null;
test("hybrid scope precedes embedding; fusion yields only revalidated references",async()=>{
 let calls=0;
 const {retrieve}=createStagedHybridRetrieval({lexical:async(_p,r)=>{
  assert.deepEqual(r.meetingIds,["meeting"]);return [hit("left"),hit("best"),hit("revoked")];
 },vectorEnabled:true,dimension:2,embedLocal:async()=>{calls++;return [1,0];},
 vector:async(_p,r)=>{assert.deepEqual(r.meetingIds,["meeting"]);return [hit("best"),hit("foreign","other"),hit("revoked")];},
 maySearch:decide,resolveEvidence:cite});
 assert.deepEqual(await retrieve({...p,accountId:"outsider"},q),[]);
 assert.equal(calls,0);
 const rows=await retrieve(p,q);
 assert.deepEqual(rows.map(r=>r.ref.segmentId),["best","left"]);
 assert.ok(rows.every(r=>!Object.hasOwn(r,"text")));
});
test("vector is opt-in and outages preserve scoped lexical matching",async()=>{
 let count=0;
 const deps={lexical:async()=>[hit("left")],maySearch:decide,resolveEvidence:cite,
  dimension:2,embedLocal:async()=>[1,0],vector:async()=>{count++;throw Error("fixture outage");}};
 const off=await createStagedHybridRetrieval(deps).retrieve(p,q);
 assert.equal(count,0);
 assert.deepEqual(await createStagedHybridRetrieval({...deps,vectorEnabled:true}).retrieve(p,q),off);
 assert.equal(count,1);
});
