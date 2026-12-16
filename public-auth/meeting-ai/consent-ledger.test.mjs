import assert from "node:assert/strict";
import test from "node:test";
import { createConsentLedger } from "./consent-ledger.mjs";

test("unanimous roster consent survives service restart but not roster change, revocation, or call end", async () => {
  let doc;
  const store = {
    async findOne({ _id }) { return doc?._id === _id ? structuredClone(doc) : null; },
    async insertOne(next) { assert.equal(doc, undefined); doc = structuredClone(next); },
    async replaceOne({ _id, version }, next) {
      if (doc?._id !== _id || doc.version !== version) return { modifiedCount: 0 };
      doc = structuredClone(next);
      return { modifiedCount: 1 };
    },
  };
  const host = { tenantId: "fictional", accountId: "host" };
  const guest = { ...host, accountId: "guest" };
  const ledger = createConsentLedger(store);
  const room = { roomId: "call-1", tenantId: host.tenantId };
  const epoch = await ledger.setRoom({ ...room, rosterSequence: 1, roster: ["host", "guest"] });
  const grant = { roomId: room.roomId, epoch, granted: true };
  assert.equal(await ledger.setConsent({ ...host, accountId: "outsider" }, grant), false);
  assert.equal(await ledger.setConsent({ ...host, tenantId: "other" }, grant), false);
  assert.equal(await ledger.setConsent(host, grant), true);
  assert.equal(await ledger.authorize(host, grant), false);
  assert.equal(await ledger.setConsent(guest, grant), true);
  const restarted = createConsentLedger(store);
  assert.equal(await restarted.authorize(guest, grant), true);
  assert.equal(await restarted.setConsent(guest, { ...grant, granted: false }), true);
  assert.equal(await ledger.authorize(host, grant), false);
  assert.equal(await ledger.setConsent(host, grant), false);
  const fresh = await ledger.setRoom({ ...room, rosterSequence: 2, roster: ["guest", "host"] });
  assert.notEqual(fresh, epoch);
  await Promise.all([host, guest].map(p => ledger.setConsent(p, { ...grant, epoch: fresh })));
  assert.equal(await ledger.authorize(host, { ...grant, epoch: fresh }), true);
  const changed = await ledger.setRoom({ ...room, rosterSequence: 3, roster: ["host"] });
  assert.notEqual(changed, fresh);
  assert.equal(await ledger.authorize(host, { ...grant, epoch: changed }), false);
  await ledger.setRoom({ ...room, rosterSequence: 4, roster: [] });
  assert.equal(await ledger.setRoom({ ...room, rosterSequence: 5, roster: ["host"] }), null);
});

test("ordered room updates and transcript writes cannot beat withdrawal", async () => {
  const docs = new Map(); let ledger, collide = false;
  const store = {
    async findOne({ _id }) { return structuredClone(docs.get(_id) ?? null); },
    async insertOne(next) { docs.set(next._id, structuredClone(next)); },
    async replaceOne({ _id, version }, next) {
      if (collide && next.snapshot?.revision === 2) {
        collide = false;
        await ledger.setConsent(host, { roomId: room.roomId, epoch, granted: false });
      }
      if (docs.get(_id)?.version !== version) return { modifiedCount: 0 };
      docs.set(_id, structuredClone(next));
      return { modifiedCount: 1 };
    },
  };
  ledger = createConsentLedger(store);
  const host = { tenantId: "fictional", accountId: "host" };
  const guest = { ...host, accountId: "guest" };
  const room = { tenantId: host.tenantId, roomId: "callA" }, roster = ["host", "guest"];
  const epoch = await ledger.setRoom({ ...room, roster, rosterSequence: 5 });
  assert.equal(await ledger.setRoom({ ...room, roster, rosterSequence: 6 }), epoch);
  for (const seq of [5, 6]) assert.equal(await ledger.setRoom({ ...room, roster: ["host"], rosterSequence: seq }), null);
  for (const user of [host, guest]) await ledger.setConsent(user, { roomId: room.roomId, epoch, granted: true });
  const snapshot = { roomId: room.roomId, epoch, revision: 1,
    segments: [{ segmentId: "s", text: "Fictional recap.", startMs: 50, endMs: 200 }] };
  assert.equal(await ledger.ingest(host, snapshot), true);
  assert.equal(await ledger.ingest(guest, snapshot), false);
  assert.equal((await ledger.readRevision(guest, snapshot)).segments[0].startMs, 50);
  assert.equal(await ledger.readRevision({ ...guest, tenantId: "other" }, snapshot), null);
  assert.equal(await ledger.readRevision({ ...guest, accountId: "outsider" }, snapshot), null);
  collide = true;
  assert.equal(await ledger.ingest(host, { ...snapshot, revision: 2 }), false);
  assert.equal(await ledger.readRevision(host, snapshot), null);
  assert.equal([...docs.values()][0].snapshot, null);
  assert.equal(await ledger.setRoom({ ...room, roomId: "closed", roster: [], rosterSequence: 9 }), null);
  assert.equal(await ledger.setRoom({ ...room, roomId: "closed", roster, rosterSequence: 8 }), null);
});

test('speech append is consent-bound, idempotent and cannot be replaced by bulk ingest', async () => {
  let doc, collision = false;
  const members = ['fictional-a', 'fictional-b'];
  const host = { tenantId: 'fictional', accountId: members[0] };
  const guest = { ...host, accountId: members[1] };
  const roomId = 'test';
  const collection = {
    findOne: async ({ _id }) => doc?._id === _id ? structuredClone(doc) : null,
    insertOne: async next => { doc = structuredClone(next); },
    replaceOne: async ({ _id, version }, next) => {
      if (collision && next.snapshot?.segments.length === 3) {
        collision = false;
        await ledger.setConsent(guest, { roomId, epoch, granted: false });
      }
      if (doc._id !== _id || doc.version !== version) return { modifiedCount: 0 };
      doc = structuredClone(next);
      return { modifiedCount: 1 };
    },
  };
  const ledger = createConsentLedger(collection);
  const epoch = await ledger.setRoom({ tenantId: host.tenantId, roomId, roster: members, rosterSequence: 1 });
  const row = { roomId, epoch, streamId: 'test-stream', ordinal: 0, text: 'Fictional launch on Thursday.' };
  assert.equal(await ledger.appendSpeech(host, row), null);
  await ledger.setConsent(host, { roomId, epoch, granted: true });
  assert.equal(await ledger.appendSpeech(host, row), null);
  await ledger.setConsent(guest, { roomId, epoch, granted: true });
  assert.equal(await ledger.appendSpeech({ ...host, accountId: 'outsider' }, row), null);
  assert.equal(await ledger.appendSpeech({ ...host, tenantId: 'foreign' }, row), null);
  const first = await ledger.appendSpeech(host, row);
  assert.equal(first.revision, 0);
  assert.equal(await ledger.appendSpeech(host, { ...row, text: 'Changed text' }), null);
  const second = await ledger.appendSpeech(guest, row);
  assert.equal(second.revision, 1);
  assert.notEqual(second.segmentId, first.segmentId);
  assert.deepEqual(await ledger.appendSpeech(host, row), first);
  const snapshot = await ledger.readRevision(guest, { roomId, epoch, revision: second.revision });
  assert.equal(snapshot.segments[0].speakerId, host.accountId);
  assert.equal(snapshot.segments[1].speakerId, guest.accountId);
  assert.equal(await ledger.ingest(host, { roomId, epoch, revision: 2,
    segments: [{ segmentId: 'not-authorized', text: 'Replacement', startMs: 0, endMs: 100 }]
  }), false);
  collision = true;
  assert.equal(await ledger.appendSpeech(guest, { ...row, ordinal: 1 }), null);
  assert.equal(await ledger.readRevision(host, { roomId, epoch, revision: 1 }), null);
  assert.equal(doc.snapshot, null);
});

test('a captured fictional utterance can be cited only at its current consent revision', async () => {
  const { createSpeechCitedAnswer } = await import("./speech-cited-answer.mjs");
  let doc;
  const ledger = createConsentLedger({
    findOne: async ({ _id }) => doc?._id === _id ? structuredClone(doc) : null,
    insertOne: async (next) => { doc = structuredClone(next); },
    replaceOne: async ({ version }, next) => {
      if (doc.version !== version) return { modifiedCount: 0 };
      doc = structuredClone(next);
      return { modifiedCount: 1 };
    },
  });
  const host = { tenantId: "fictional", accountId: "host" };
  const guest = { ...host, accountId: "guest" };
  const roomId = "fictional-call";
  const epoch = await ledger.setRoom({ tenantId: host.tenantId, roomId, roster: ["host", "guest"], rosterSequence: 1 });
  for (const p of [host, guest]) await ledger.setConsent(p, { roomId, epoch, granted: true });
  const text = "The fictional moon sail launch is Thursday.";
  const { revision, segmentId } = await ledger.appendSpeech(guest, { roomId, epoch, streamId: "fixture", ordinal: 0, text });
  const context = { roomId, epoch, revision };
  const answer = createSpeechCitedAnswer(ledger);
  const question = "When is the moon sail launch?";
  const result = await answer(host, context, question);
  assert.equal(result.status, "cited_excerpts");
  assert.equal(result.body[0].text, text);
  assert.equal(result.evidence[0].ref.segmentId, segmentId);
  assert.equal((await answer({ ...host, accountId: "outsider" }, context, question)).status, "no_answer");
  assert.equal((await answer(host, context, "What was the price of the telescope?")).status, "no_answer");
  await ledger.setConsent(guest, { roomId, epoch, granted: false });
  assert.equal((await answer(host, context, question)).status, "no_answer");
});

test('post-call citations require unanimous separate retention consent and stop after withdrawal or expiry', async () => {
  const { createSpeechCitedAnswer } = await import("./speech-cited-answer.mjs");
  const docs = new Map();
  let time = 100000;
  const ledger = createConsentLedger({
    findOne: async ({ _id }) => structuredClone(docs.get(_id) ?? null),
    insertOne: async (next) => { docs.set(next._id, structuredClone(next)); },
    replaceOne: async ({ _id, version }, next) => {
      if (docs.get(_id).version !== version) return { modifiedCount: 0 };
      docs.set(_id, structuredClone(next));
      return { modifiedCount: 1 };
    },
  }, { now: () => time });
  const tenantId = "fictional";
  const a = { tenantId, accountId: "alice" };
  const b = { tenantId, accountId: "bob" };
  const outsider = { tenantId, accountId: "outsider" };
  const phrase = "The moon sail launch moves to Thursday.";
  async function start(roomId) {
    const epoch = await ledger.setRoom({ tenantId, roomId, roster: ["alice", "bob"], rosterSequence: 0 });
    const context = { roomId, epoch, revision: 0 };
    for (const p of [a, b]) await ledger.setConsent(p, { ...context, granted: true });
    await ledger.appendSpeech(a, { ...context, streamId: "fixture", ordinal: 0, text: phrase });
    return context;
  }
  const answer = createSpeechCitedAnswer(ledger, { finalized: true });
  const question = "When is the moon sail launch?";
  const refused = await start("no-retention");
  assert.equal(await ledger.allowPostCallRecap(a, refused), true);
  assert.equal(await ledger.finishForPostCallRecap({ tenantId, ...refused }), null);
  assert.equal((await answer(a, refused, question)).status, "no_answer");
  const approved = await start("approved");
  assert.equal(await ledger.allowPostCallRecap(outsider, approved), false);
  for (const p of [a, b]) assert.equal(await ledger.allowPostCallRecap(p, approved), true);
  assert.equal(await ledger.finishForPostCallRecap({ tenantId, ...approved }), 0);
  assert.equal(await ledger.appendSpeech(a, { ...approved, streamId: "fixture", ordinal: 1, text: phrase }), null);
  assert.equal((await answer(b, approved, question)).body[0].text, phrase);
  assert.equal((await answer(outsider, approved, question)).status, "no_answer");
  assert.equal(await ledger.withdrawPostCallRecap(b, approved), true);
  assert.equal(await ledger.finishForPostCallRecap({ tenantId, ...approved }), null);
  assert.equal((await answer(a, approved, question)).status, "no_answer");
  const expiring = await start("expiring");
  for (const p of [a, b]) await ledger.allowPostCallRecap(p, expiring);
  assert.equal(await ledger.finishForPostCallRecap({ tenantId, ...expiring }), 0);
  time += 86400000;
  assert.equal(await ledger.readFinalizedSpeech(b, expiring), null);
});
