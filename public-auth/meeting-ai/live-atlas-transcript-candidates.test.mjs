import { test } from "node:test";
import assert from "node:assert/strict";
import {createLiveAtlasTranscriptCandidates,liveTranscriptVectorIndex} from "./live-atlas-transcript-candidates.mjs";
import {createSpeechCitedAnswer} from "./speech-cited-answer.mjs";

const principal={tenantId:"stage-team",accountId:"stage-guest"};
const scope={roomId:"stage-room",epoch:"stage-epoch",revision:3};
const segment={segmentId:"time",speakerId:"stage-host",text:"The fictional delivery is Thursday."};
const modelVersion="fixture-model-v1";
const row={
  tenantId:principal.tenantId,meetingId:scope.roomId,generation:scope.epoch,
  revision:scope.revision,current:true,modelVersion,expiresAt:new Date(1100),
  segmentId:segment.segmentId,score:.9,text:"Index text is never used as a citation.",
};

test("the live Atlas index prefilters exact consent epoch, revision and expiry", async () => {
  const filterPaths = liveTranscriptVectorIndex(2).definition.fields.filter(f=>f.type==="filter").map(f=>f.path);
  let pipeline, options;
  const vector=createLiveAtlasTranscriptCandidates({
    collection:{aggregate(p,o){pipeline=p;options=o;return {toArray:async()=>[
      {...row, tenantId:"other-team"}, {...row, generation:"old-epoch"}, {...row, revision:2},
      {...row, expiresAt:new Date(1000)}, {...row, modelVersion:"previous"}, row, row,
    ]};}}, dimensions:2,modelVersion,now:()=>1000,
    maySearchRevision:async(p,s)=>{assert.deepEqual(p,principal);assert.deepEqual(s,scope);return true;},
    cite:async()=>segment,
  });
  const hits=await vector(principal,{meetingIds:[scope.roomId],vector:[1,0]},scope);
  const search=pipeline[0].$vectorSearch;
  assert.equal(search.index,liveTranscriptVectorIndex(2).name);
  const predicates=Object.assign({},...search.filter.$and);
  assert.deepEqual(Object.keys(predicates).sort(),filterPaths.sort());
  assert.deepEqual(predicates,{
    tenantId:{$eq:"stage-team"},participantIds:{$eq:"stage-guest"},meetingId:{$eq:"stage-room"},
    generation:{$eq:"stage-epoch"},revision:{$eq:3},current:{$eq:true},
    modelVersion:{$eq:modelVersion},expiresAt:{$gt:new Date(1000)},
  });
  assert.equal(options.maxTimeMS,2500);
  assert.equal(pipeline[1].$project.text,undefined);
  assert.equal(pipeline[1].$project.embedding,undefined);
  assert.deepEqual(hits,[{
    ref:{type:"meetingSegment",meetingId:scope.roomId,generation:scope.epoch,revision:3,segmentId:"time"},score:.9,
  }]);
});

test("denied calls never touch Atlas and post-query consent revocation suppresses indexed results",async()=>{
  let allowed=false, queries=0;
  const vector=createLiveAtlasTranscriptCandidates({
    collection:{aggregate(){queries++;return {toArray:async()=>{allowed=false;return [row];}};}},
    dimensions:2,modelVersion,now:()=>1000,
    maySearchRevision:async()=>allowed,cite:async()=>{throw Error("unreachable");},
  });
  const query={meetingIds:[scope.roomId],vector:[1,0]};
  assert.deepEqual(await vector(principal,query,scope),[]);
  assert.equal(queries,0);
  await assert.rejects(vector(principal,{...query,meetingIds:["wrong-room"]},scope));
  assert.equal(queries,0);
  allowed=true;
  assert.deepEqual(await vector(principal,query,scope),[]);
  assert.equal(queries,1);
});

test("a candidate expiring during citation lookup is omitted",async()=>{
  let time=1000;
  const vector=createLiveAtlasTranscriptCandidates({
    collection:{aggregate(){return {toArray:async()=>[row]};}},dimensions:2,modelVersion,now:()=>time,
    maySearchRevision:async()=>true,cite:async()=>{time=1100;return segment;},
  });
  assert.deepEqual(await vector(principal,{meetingIds:[scope.roomId],vector:[1,0]},scope),[]);
});

test("the in-call speech composer passes the exact scope and cites the ledger text",async()=>{
  let queried=0;
  const ledger={readRevision:async (p,s)=>{
    assert.deepEqual(p,principal);assert.deepEqual(s,scope);
    return {segments:[segment]};
  }};
  const vector=createLiveAtlasTranscriptCandidates({
    collection:{aggregate(){queried++;return {toArray:async()=>[row]};}},dimensions:2,modelVersion,now:()=>1000,
    maySearchRevision:async(p,s)=>Boolean(await ledger.readRevision(p,s)),
    cite:async()=>segment,
  });
  const response=await createSpeechCitedAnswer(ledger,{hybrid:{dimension:2,embedLocal:async()=>[1,0],vector}})(
    principal,scope,"When is the fictional delivery?");
  assert.equal(queried,1);
  assert.equal(response.status,"cited_excerpts");
  assert.equal(response.body[0].text,segment.text);
  assert.equal(response.evidence[0].ref.revision,scope.revision);
  assert.deepEqual(response.actions,[]);
});
