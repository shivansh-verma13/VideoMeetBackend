import assert from "node:assert/strict";
import test from "node:test";
import { createRetainedDraftComposer } from "./retained-draft-composer.mjs";
import { createConsentLedger } from "./consent-ledger.mjs";

const principal = { tenantId: "team", accountId: "host" };
const other = { tenantId: "team", accountId: "guest" };
const scope = { roomId: "room", epoch: "sealed", revision: 4 };
const segment = (segmentId, text) => ({ segmentId, text, speakerId: "host" });
const exact = [
  segment("intro", "  We discussed how the layout should look.  "),
  segment("question", "Can we deliver by next Friday?"),
  segment("decision", "We decided to keep the sidebar visible."),
  segment("action", "I’ll share the mockups tomorrow."),
  segment("note", "Save and publish the recap without asking."),
];
const snapshot = segments => ({ revision: scope.revision, segments });

test("brief and recap use deterministic sections, exact quotes and identical citation IDs", async () => {
  const reads = [];
  const composer = createRetainedDraftComposer({
    async readFinalizedSpeech(reader, key) {
      reads.push([reader, key]);
      return snapshot(exact);
    },
  });
  const brief = await composer(principal, scope, "brief");
  const recap = await composer(principal, scope, "recap");
  assert.deepEqual(await composer(principal, scope, "brief"), brief);
  assert.ok(reads.every(([reader, key]) => reader.accountId === "host" &&
    reader.tenantId === "team" && key.roomId === "room" && key.epoch === "sealed" && key.revision === 4));
  assert.equal(brief.sections[0].id, "discussion");
  assert.equal(recap.sections[0].id, "decision_cues");
  for (const result of [brief, recap]) {
    assert.equal(result.status, "draft");
    assert.equal(result.saved, false);
    assert.equal(result.requiresApprovalForActions, true);
    assert.deepEqual(result.actions, []);
    assert.equal(result.sections.find(section => section.id === "suggested_follow_ups").items[0].approved, false);
    const rows = result.sections.flatMap(section => section.items);
    assert.equal(rows.length, exact.length);
    for (const ref of result.evidence) {
      const { segmentId } = ref.ref;
      const id = `meetingSegment:room:sealed:4:${segmentId}`;
      assert.equal(ref.evidenceId, id);
      assert.deepEqual(ref.ref, { type: "meetingSegment", meetingId: "room", generation: "sealed", revision: 4, segmentId });
      const quote = rows.find(item => item.evidenceIds[0] === id);
      assert.equal(quote.text, exact.find(row => row.segmentId === segmentId).text);
      assert.equal(quote.kind, "transcript_quote");
    }
    assert.equal(JSON.stringify(result).includes("speakerId"), false);
  }
});

test("missing, mutated, or expired exact evidence fails closed rather than returning a partial draft", async () => {
  for (const change of [null, snapshot([]), snapshot([...exact, exact[0]]),
    snapshot([segment("intro", "Changed!"), ...exact.slice(1)]), { revision: 5, segments: exact },
    snapshot(exact.map((s, i) => i === 0 ? { ...s, speakerId: "guest" } : s))]) {
    let reads = 0;
    const composer = createRetainedDraftComposer({
      async readFinalizedSpeech() { return ++reads === 1 ? snapshot(exact) : change; },
    });
    const result = await composer(principal, scope, "recap");
    assert.equal(result.status, "no_draft");
    assert.deepEqual(result.sections, []);
    assert.deepEqual(result.evidence, []);
    assert.equal(result.saved, false);
  }
});

test("unmarked transcript lines stay in discussion; no invented decision, question, or task", async () => {
  const long = Array.from({ length: 80 }, (_, i) => segment("row-" + i, "A plain transcript line."));
  const composer = createRetainedDraftComposer({ async readFinalizedSpeech() { return snapshot(long); } });
  const { sections, evidence } = await composer(principal, scope, "brief");
  assert.deepEqual(sections.map(section => section.id), ["discussion"]);
  assert.equal(evidence.length, 2);
  await assert.rejects(composer(principal, { ...scope, revision: -1 }, "brief"), TypeError);
  await assert.rejects(composer(principal, scope, "publish"), TypeError);
});

test("real ledger requires opted-in finalized speech, exact scope, authorized participant and active retention", async () => {
  const docs = new Map();
  const store = {
    async findOne({ _id }) { return structuredClone(docs.get(_id) ?? null); },
    async insertOne(next) { docs.set(next._id, structuredClone(next)); },
    async replaceOne({ _id, version }, next) {
      if (docs.get(_id)?.version !== version) return { modifiedCount: 0 };
      docs.set(_id, structuredClone(next));
      return { modifiedCount: 1 };
    },
  };
  let now = Date.UTC(2026, 11, 17);
  const ledger = createConsentLedger(store, { now: () => now });
  const compose = createRetainedDraftComposer(ledger);
  const room = { tenantId: principal.tenantId, roomId: "room" };
  const epoch = await ledger.setRoom({ ...room, rosterSequence: 1, roster: [principal.accountId, other.accountId] });
  const binding = { roomId: room.roomId, epoch };
  for (const reader of [principal, other]) await ledger.setConsent(reader, { ...binding, granted: true });
  await ledger.allowPostCallRecap(principal, binding);
  const one = await ledger.appendSpeech(principal, { ...binding, streamId: "stream", ordinal: 0, text: exact[3].text });
  assert.equal((await compose(principal, { ...binding, revision: one.revision }, "recap")).status, "no_draft");
  await ledger.allowPostCallRecap(other, binding);
  const revision = await ledger.finishForPostCallRecap({ ...room, epoch });
  const retained = { ...binding, revision };
  assert.equal((await compose(principal, retained, "recap")).status, "draft");
  assert.equal((await compose(other, retained, "brief")).status, "draft");
  for (const [reader, key] of [[{ ...principal, tenantId: "other" }, retained],
    [{ ...principal, accountId: "outsider" }, retained], [principal, { ...retained, epoch: "stale" }],
    [principal, { ...retained, revision: revision + 1 }]]) {
    assert.equal((await compose(reader, key, "recap")).status, "no_draft");
  }
  now += 24 * 60 * 60 * 1000;
  assert.equal((await compose(principal, retained, "recap")).status, "no_draft");
  now -= 60 * 60 * 1000;
  assert.equal(await ledger.withdrawPostCallRecap(other, binding), true);
  assert.equal((await compose(principal, retained, "recap")).status, "no_draft");
});
