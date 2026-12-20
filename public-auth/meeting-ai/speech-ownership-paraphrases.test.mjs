import test from "node:test";
import assert from "node:assert/strict";
import { createSpeechCitedAnswer } from "./speech-cited-answer.mjs";

const principal = { tenantId:"tenant",accountId:"host" };
const scope = { roomId:"room",epoch:"epoch",revision:3 };
const question = "Who is responsible for the scan code by the entrance?";
const direct = "Inez owns the gallery QR sign.";
const line = (text,segmentId="one")=>({text,segmentId,speakerId:"host"});
const search = (lines, read = async () => ({segments:lines})) => createSpeechCitedAnswer({readRevision:read});

test("uses the exact reviewed ownership quote for a QR paraphrase",async()=>{
  const hit=await search([line(direct),line("The entrance volunteers ate lunch.","two")])(principal,scope,question);
  assert.deepEqual(hit.body.map(x=>x.text),[direct]);
  assert.equal(hit.evidence[0].ref.segmentId,"one");
  assert.equal(hit.evidence[0].ref.revision,3);
  assert.deepEqual(hit.actions,[]);
});
test("the paraphrase is not permission to guess an owner, answer a date, or use provisional speech",async()=>{
  for(const [text,q] of [
    ["Inez inspected the gallery QR sign.",question],
    ["Inez does not own the gallery QR sign.",question],
    ["Inez might own the gallery QR sign.",question],
    ["Inez is not responsible for the scan code by the entrance.",question],
    ["Alex said Inez owns the gallery QR sign.",question],
    ["Was the scan code by the entrance printed today?",question],
    ["Does Inez own the gallery QR sign?",question],
    ["Inez owns the catering budget.",question],
    [direct,"When is the scan code ready?"],
  ]) assert.equal((await search([line(text)])(principal,scope,q)).status,"no_answer",text);
  assert.equal((await search([{...line(direct),speakerId:null}])(principal,scope,question)).status,"no_answer");
});
test("withdrawal before release discards paraphrase citations",async()=>{
  let reads=0;
  const answer=search([],async()=>++reads<=2?{segments:[line(direct)]}:null);
  assert.equal((await answer(principal,scope,question)).status,"no_answer");
  assert.equal(reads,3);
});

test("returns the exact instruction, including its negation, for a dispatch paraphrase",async()=>{
  const q="What was the dispatch timing for the signed document?";
  const exact="Do not send the signed copy before Friday.";
  const hits=await search([line(exact),line("Send the unsigned copy on Tuesday.","two"),
    line("The signed document is ready on Thursday.","three")])(principal,scope,q);
  assert.deepEqual(hits.body.map(x=>x.text),[exact]);
});
