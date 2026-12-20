import assert from "node:assert/strict";
import test from "node:test";
import { createLocalReviewedVectorIndex } from "./local-reviewed-vector-index.mjs";
import { createRetainedMeetingSearch } from "./retained-meeting-search.mjs";

test("sparse cosine vectors rank a focused phrase above scattered overlapping words", () => {
  const docs = [
    { ref: "scattered", text: "Blue folders, green folders, and the cabinet contain signed documents." },
    { ref: "focused", text: "Signed documents ship Tuesday." },
    { ref: "irrelevant", text: "Catering will bring tea." },
  ];
  const index = createLocalReviewedVectorIndex(docs);
  const results = index.search("signed documents");
  assert.deepEqual(results.map(x => x.ref), ["focused", "scattered"]);
  assert.ok(results[0].score > results[1].score);
  assert.ok(results.every(x => x.score > 0 && x.score <= 1.000001));
  assert.deepEqual(index.search("where is the"), []);
});

const tenantId = "public-videomeet";
const principal = { tenantId, accountId: "fictional-a" };
const question = "When do the signed documents ship?";
const meeting = (roomId, text) => ({
  tenantId, roomId, epoch: "fictional-epoch", revision: 1,
  segments: [{ segmentId: "line-" + roomId, speakerId: principal.accountId, text }],
});

test("only exact authorized revisions enter local retrieval and a later withdrawal invalidates quotes", async () => {
  const valid = meeting("authorized", "Signed documents ship Tuesday.");
  const privateMeeting = meeting("private", "Signed documents ship Monday.");
  let reads = 0, allowed = true;
  const ledger = {
    async locateRecentReviewedMeetings(actor) {
      return actor.accountId === principal.accountId ? [valid, privateMeeting] : [];
    },
    async readFinalizedSpeech(actor, scope) {
      assert.deepEqual(actor, principal);
      if (scope.roomId !== valid.roomId) return null;
      assert.equal(scope.epoch, valid.epoch);
      assert.equal(scope.revision, valid.revision);
      reads++;
      return allowed ? valid : null;
    },
  };
  const answer = createRetainedMeetingSearch(ledger);
  const result = await answer(principal, question);
  assert.equal(result.status, "cited_excerpts");
  assert.equal(result.body[0].text, valid.segments[0].text);
  assert.equal(result.evidence[0].ref.meetingId, valid.roomId);
  assert.ok(reads >= 3);
  allowed = false;
  assert.equal((await answer(principal, question)).status, "no_answer");
  assert.equal((await answer({...principal, accountId: "fictional-outsider"}, question)).status, "no_answer");
  allowed = true;
  assert.equal((await answer(principal, "Who booked catering?")).status, "no_answer");
});

test("withdrawal between ranking and final citation validation fails closed", async () => {
  const valid = meeting("authorized", "Signed documents ship Tuesday.");
  let reads = 0;
  const answer = createRetainedMeetingSearch({
    async locateRecentReviewedMeetings() { return [valid]; },
    async readFinalizedSpeech() { return ++reads < 3 ? valid : null; },
  });
  assert.deepEqual((await answer(principal, question)).body, []);
  assert.ok(reads >= 3);
});
