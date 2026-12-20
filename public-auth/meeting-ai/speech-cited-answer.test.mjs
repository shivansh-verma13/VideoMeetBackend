import test from "node:test";
import assert from "node:assert/strict";
import {createSpeechCitedAnswer} from "./speech-cited-answer.mjs";

const scope={roomId:"fictional-review",epoch:"only-epoch",revision:11};
const principal={tenantId:"fictional-tenant",accountId:"fixture-owner"};
const question="When did we review the budget draft?";
const correct={segmentId:"budget-source",speakerId:"fixture-owner",text:"Budget draft review: Friday at noon."};
const decoys=Array.from({length:10},(_,i)=>({segmentId:`decoy-${i}`,speakerId:"fixture-owner",text:"When did we review the seating chart?"}));

test("a date question preserves the matching quote ahead of ten boilerplate decoys",async()=>{
  const read=async(p,s)=>{assert.deepEqual(p,principal);assert.deepEqual(s,scope);return {segments:[correct,...decoys]};};
  for(const finalized of [false,true]){
    const answer=createSpeechCitedAnswer({readRevision:read,readFinalizedSpeech:read},{finalized});
    const result=await answer(principal,scope,question);
    assert.equal(result.status,"cited_excerpts");
    assert.equal(result.body[0].text,correct.text);
    assert.equal(result.evidence[0].ref.segmentId,correct.segmentId);
  }
});

test("an apparent date question with nothing on topic still abstains",async()=>{
  const answer=createSpeechCitedAnswer({readRevision:async()=>({segments:decoys})});
  const result=await answer(principal,scope,question);
  assert.equal(result.status,"no_answer");
  assert.deepEqual(result.body,[]);
});
