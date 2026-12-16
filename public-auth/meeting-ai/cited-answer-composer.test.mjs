import test from "node:test";
import assert from "node:assert/strict";
import {createCitedAnswerComposer} from "./cited-answer-composer.mjs";
import {scopedTranscriptStore} from "./scoped-transcript-store.mjs";
import {openTranscriptCollection} from "./transcript-sqlite.js";

const principal={tenantId:"fox",accountId:"host"};
const input={meetingIds:["planning"],question:"What was the workshop budget?"};
const ref=(segmentId="chosen",override={})=>({type:"meetingSegment",meetingId:"planning",generation:"fixture",revision:2,segmentId,...override});
const row={segmentId:"chosen",text:"The workshop budget was 75 fictional credits."};
const fixture=async t=>{
 const collection=openTranscriptCollection(":memory:");
 t.after(()=>collection.close());
 const store=scopedTranscriptStore(collection);
 const generation=await store.begin({tenantId:principal.tenantId,meetingId:"planning",participants:[principal.accountId]});
 assert.ok(await store.publish({tenantId:principal.tenantId,meetingId:"planning",generation,revision:2,
   segments:[{...row,startMs:0,endMs:1000}]}));
 return {store,generation};
};

test("composes exact versioned quotes through the existing scoped repository",async t=>{
 const {store}=await fixture(t);
 const bot=createCitedAnswerComposer({retrieve:store.search,resolveEvidence:store.cite});
 const result=await bot.answer(principal,input);
 assert.equal(result.status,"cited_excerpts");
 assert.deepEqual(result.body,[{kind:"transcript_quote",text:row.text,evidenceIds:[result.evidence[0].evidenceId]}]);
 assert.equal(result.evidence[0].ref.revision,2);
 assert.equal(result.evidence[0].ref.segmentId,row.segmentId);
 assert.deepEqual(result.actions,[]);assert.equal(result.saved,false);
 assert.equal((await bot.answer({...principal,accountId:"guest"},input)).status,"no_answer");
 assert.equal((await bot.answer({...principal,tenantId:"other_tenant"},input)).status,"no_answer");
});
test("fails closed if evidence access changes between ranking and composition",async t=>{
 const {store,generation}=await fixture(t);
 const bot=createCitedAnswerComposer({retrieve:async(p,params)=>{
  const hits=await store.search(p,params);
  await store.revoke({tenantId:principal.tenantId,meetingId:"planning",generation});
  return hits;
 },resolveEvidence:store.cite});
 const result=await bot.answer(principal,input);
 assert.equal(result.status,"no_answer");assert.deepEqual(result.evidence,[]);
});
test("drops out-of-scope, duplicate, fabricated, stale and irrelevant candidates",async()=>{
 const calls=[];
 const bot=createCitedAnswerComposer({retrieve:async()=>[
  {ref:ref("other",{meetingId:"not-admitted"}),score:9},
  {ref:ref("stale",{revision:1}),score:8,segment:{text:row.text}},
  {ref:ref("noise"),score:7},
  {ref:ref("fake"),score:6},
  {ref:ref(),score:5,segment:{text:"FABRICATED RANKER TEXT"}},
  {ref:ref(),score:4}],resolveEvidence:async(_,r)=>{
   calls.push(r.segmentId);
   if(r.segmentId==="noise")return {segmentId:"noise",text:"The windows are open."};
   if(r.segmentId==="fake")return {segmentId:"different",text:row.text};
   return r.segmentId==="chosen"?row:null;
 }});
 const result=await bot.answer(principal,input);
 assert.deepEqual(calls,["stale","noise","fake","chosen","chosen"]);
 assert.equal(result.body.length,1);
 assert.equal(result.body[0].text,row.text);
 assert.equal(result.evidence.length,1);
});
test("commands require the separate approval workflow and never invoke retrieval",async()=>{
 const fail=async()=>{throw Error("should not call any adapter");};
 const bot=createCitedAnswerComposer({retrieve:fail,resolveEvidence:fail});
 const result=await bot.answer(principal,{...input,question:"Please send the workshop budget"});
 assert.equal(result.reason,"action_requires_separate_approval");
 assert.deepEqual(result.actions,[]);assert.equal(result.saved,false);
});
test("refuses empty input and unsupported questions without inventing a result",async()=>{
 const bot=createCitedAnswerComposer({retrieve:async()=>[{ref:ref(),score:1}],resolveEvidence:async()=>row});
 assert.equal((await bot.answer(principal,{...input,question:"Who verified the travel date?"})).status,"no_answer");
 assert.equal((await bot.answer(principal,{...input,question:" "})).reason,"invalid_question");
});

test("withholds a composed quote if its final revalidation fails",async()=>{
 let reads=0;
 const bot=createCitedAnswerComposer({retrieve:async()=>[{ref:ref(),score:1}],resolveEvidence:async()=>++reads===1?row:null});
 const result=await bot.answer(principal,input);
 assert.equal(result.status,"no_answer");assert.equal(result.body.length,0);
});
