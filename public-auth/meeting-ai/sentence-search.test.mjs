import assert from "node:assert/strict";
import test from "node:test";
import {loadSentenceSearch} from "./sentence-search.mjs";
import {createSpeechCitedAnswer} from "./speech-cited-answer.mjs";
import {createRetainedMeetingSearch} from "./retained-meeting-search.mjs";

const semantic=await loadSentenceSearch();
const principal={tenantId:"public-videomeet",accountId:"alice"};
const scope={tenantId:principal.tenantId,roomId:"meeting",epoch:"epoch",revision:2};
const lines=[
  {speakerId:"alice",segmentId:"decision",text:"Release postponed."},
  {speakerId:"bob",segmentId:"other",text:"Breakfast is oatmeal."}
];
test("published sentence weights retrieve a paraphrase with no shared content words in a call and retained history", async()=>{
  const ledger={
    readRevision:async()=>({segments:lines}),
    readFinalizedSpeech:async p=>p.accountId==="alice"?{segments:lines}:null,
    locateRecentReviewedMeetings:async()=>[scope]
  };
  const history=createRetainedMeetingSearch(ledger,{semantic});
  for(const run of [q=>createSpeechCitedAnswer(ledger,{semantic})(principal,scope,q),q=>history(principal,q)]){
    const answer=await run("Launch delayed?");
    assert.equal(answer.status,"cited_excerpts");
    assert.deepEqual(answer.body.map(row=>row.text),["Release postponed."]);
    assert.equal(answer.evidence[0].ref.segmentId,"decision");
    assert.equal((await run("Who paid our electricity bill?")).status,"no_answer");
  }
  assert.equal((await history({...principal,accountId:"outsider"},"Launch delayed?")).status,"no_answer");
});
test("withdrawal while ranking removes semantic results before quoting", async()=>{
  let reads=0;
  const search=createRetainedMeetingSearch({
    locateRecentReviewedMeetings:async()=>[scope],
    readFinalizedSpeech:async()=>++reads===1?{segments:lines}:null
  },{semantic});
  assert.equal((await search(principal,"Launch delayed?")).status,"no_answer");
});
