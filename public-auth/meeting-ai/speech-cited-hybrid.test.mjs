import assert from "node:assert/strict";
import { test } from "node:test";
import { createSpeechCitedAnswer } from "./speech-cited-answer.mjs";

const scope = { roomId: "room", epoch: "epoch", revision: 2 };
const principal = { accountId: "participant", tenantId: "team" };
const question = "When is the delivery deadline?";
const segments = [
  { segmentId: "first", speakerId: "speaker", text: "The delivery deadline is Thursday." },
  { segmentId: "second", speakerId: "speaker", text: "The delivery deadline is Friday." },
];
const hit = (segmentId, changes = {}) => ({
  ref: { type: "meetingSegment", meetingId: "room", generation: "epoch", revision: 2, segmentId, ...changes },
  score: .9, segment: { segmentId, text: "Wrong quote from candidate index" },
});

test("hybrid reorders fictional evidence, but resolves the exact authoritative segment", async () => {
  const ledger = { readRevision: async () => ({ segments }) };
  const baseline = await createSpeechCitedAnswer(ledger)(principal, scope, question);
  assert.equal(baseline.evidence[0].ref.segmentId, "second");
  const answer = createSpeechCitedAnswer(ledger, { hybrid: {
    dimension: 2, embedLocal: async q => { assert.equal(q, question); return [1, 0]; },
    vector: async (caller, query) => {
      assert.deepEqual(caller, principal);
      assert.deepEqual(query, { meetingIds: ["room"], vector: [1, 0] });
      return [hit("second", { revision: 1 }), hit("second", { generation: "old" }),
        hit("second", { meetingId: "other" }), hit("first")];
    },
  } });
  const response = await answer(principal, scope, question);
  assert.equal(response.evidence[0].ref.segmentId, "first");
  assert.equal(response.body[0].text, segments[0].text);
  assert.deepEqual(response.actions, []);
  assert.equal(response.saved, false);
});

test("vector outage falls back to lexical; withdrawal discards even already-fetched candidates", async () => {
  let allowed = true;
  let fetches = 0;
  let withdraw = false;
  const ledger = { readRevision: async () => allowed ? { segments } : null };
  const answer = createSpeechCitedAnswer(ledger, { hybrid: {
    dimension: 2, embedLocal: async () => [1, 0],
    vector: async () => {
      fetches++;
      if (!withdraw) throw new Error("provider unavailable");
      allowed = false;
      return [hit("first")];
    },
  } });
  const fallback = await answer(principal, scope, question);
  assert.equal(fallback.evidence[0].ref.segmentId, "second");
  withdraw = true;
  const revoked = await answer(principal, scope, question);
  assert.equal(revoked.status, "no_answer");
  assert.deepEqual(revoked.body, []);
  const denied = await answer(principal, scope, question);
  assert.equal(denied.status, "no_answer");
  assert.equal(fetches, 2);
});

test("fictional HTTP handler exposes hybrid only to the signed-in call roster", async () => {
  const { createStagingSpeechHandlers } = await import("./staging-speech-handlers.mjs");
  let queries = 0;
  let consent = true;
  const deps = {
    enabled: true, fictionalOnly: true,
    sameOrigin: req => req.origin === "https://staging.example",
    sessionUser: req => req.accountId && ({ id: req.accountId }),
    resolveCurrent: async req => req.roomId === "room" ? {
      fictional: true, roomId: "room", epoch: "epoch", tenantId: "team", roster: ["participant", "speaker"],
    } : null,
    ledger: { appendSpeech() {}, readRevision: async () => consent ? { segments } : null },
    hybrid: { dimension: 2, embedLocal: async () => [1, 0], vector: async () => {
      queries++;
      return [hit("first")];
    } },
  };
  assert.equal(createStagingSpeechHandlers({ ...deps, fictionalOnly: false }), null);
  const { answer } = createStagingSpeechHandlers(deps);
  const call = async (accountId, origin = "https://staging.example") => {
    const res = { setHeader(name, value) { if (name === "Cache-Control") assert.equal(value, "no-store"); },
      status(value) { this.code = value; return this; },
      json(value) { return { code: this.code, json: value }; } };
    return answer({ accountId, origin, body: { ...scope, question } }, res);
  };
  assert.equal((await call()).code, 401);
  assert.equal((await call("outsider")).code, 404);
  assert.equal((await call("participant", "https://different.example")).code, 403);
  assert.equal(queries, 0);
  const allowed = await call("participant");
  assert.equal(allowed.code, 200);
  assert.equal(allowed.json.evidence[0].ref.segmentId, "first");
  assert.equal(queries, 1);
  consent = false;
  assert.equal((await call("participant")).code, 404);
  assert.equal(queries, 1);
});
