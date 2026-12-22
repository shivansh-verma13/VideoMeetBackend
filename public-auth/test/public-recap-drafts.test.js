import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { MongoClient } from "mongodb";
import { openMongoAuthStore } from "../mongo-auth-store.js";

const fixtureUri = process.env.VIDEOMEET_TEST_MONGODB_URI;
const tenantId = "public-videomeet";

async function fixture(t) {
  assert.match(fixtureUri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=vmfixture$/);
  const uri = fixtureUri.replace("/?", "/videomeet_public?");
  const open = async () => {
    const store = await openMongoAuthStore(uri, { mode: "public" });
    t.after(() => store.close());
    return store;
  };
  const store = await open();
  const raw = await new MongoClient(uri).connect();
  t.after(() => raw.close());
  const collection = raw.db("videomeet_public").collection("public_recap_drafts");
  const salt = randomBytes(16), expected = randomBytes(64);
  const account = async () => {
    const key = randomUUID(), session = randomUUID();
    const user = await store.signup(key, key, salt, expected);
    assert.equal(await store.addSession(session, user, Date.now() + 60_000, Date.now(), { key, expected }), true);
    return { id: user.id, remove: () => store.deleteAccount(key, user.id, expected, session, Date.now()) };
  };
  const owner = await account(), guest = await account();
  const history = await store.openPublicReviewedHistory();
  const actor = person => ({ tenantId, accountId: person.id });
  const call = async () => {
    const scope = { roomId: randomUUID(), epoch: randomUUID() }, participantIds = [owner.id, guest.id];
    assert.ok(await history.persistClosed({ tenantId, ...scope, participantIds, ownerId: owner.id, closedAt: Date.now(),
      revision: 1, approvals: participantIds.map(accountId => ({ accountId, epoch: scope.epoch, revision: 1 })),
      segments: [{ segmentId: randomUUID(), speakerId: owner.id, text: "We decided to print on Friday." }] }));
    return scope;
  };
  const count = scope => collection.countDocuments({ roomId: scope.roomId });
  return { open, store, history, collection, owner, guest, actor, call, count };
}

const options = { skip: !fixtureUri, timeout: 60_000 };

test("public recap drafts survive a restart, expire with the lines and are removed for both", options, async t => {
  const f = await fixture(t);
  const recaps = await f.store.openPublicRecapDrafts({ history: f.history });
  const scope = await f.call();
  const mine = await recaps.get(f.actor(f.owner), scope);
  assert.equal((await recaps.approve(f.actor(f.owner), { ...scope, version: mine.version })).state, "approved");
  assert.ok(await recaps.get(f.actor(f.guest), scope));

  const restarted = await f.open();
  const again = await restarted.openPublicRecapDrafts({ history: await restarted.openPublicReviewedHistory() });
  assert.equal((await again.get(f.actor(f.owner), scope)).state, "approved");

  const ttl = (await f.collection.listIndexes().toArray()).find(x => x.name === "public_recap_drafts_expiry_v1");
  assert.equal(ttl.expireAfterSeconds, 0);
  assert.equal((await f.collection.findOne({ roomId: scope.roomId })).purgeAt.getTime(), mine.expiresAt);

  // Removal runs from a store that never opened drafts, as with the switch off.
  const off = await f.open();
  assert.equal(await (await off.openPublicReviewedHistory()).revoke(f.actor(f.guest), scope), true);
  assert.equal(await f.count(scope), 0);
  assert.equal(await again.get(f.actor(f.owner), scope), null);
});

test("removal between reading the lines and saving the draft leaves no draft", options, async t => {
  const f = await fixture(t);
  const scope = await f.call();
  // The reader keeps handing back the old lines, so only the insert transaction can refuse the draft.
  let stale;
  const history = { ...f.history, readFinalizedSpeech: async (actor, ref) => {
    if (stale) return stale;
    stale = await f.history.readFinalizedSpeech(actor, ref);
    assert.equal(await f.history.revoke(actor, ref), true);
    return stale;
  } };
  const recaps = await f.store.openPublicRecapDrafts({ history });
  assert.equal(await recaps.get(f.actor(f.owner), scope), null);
  assert.equal(await f.count(scope), 0);
});

test("removal racing with creation leaves no draft", options, async t => {
  const f = await fixture(t);
  const recaps = await f.store.openPublicRecapDrafts({ history: f.history });
  for (let i = 0; i < 8; i++) {
    const scope = await f.call();
    await Promise.all([recaps.get(f.actor(f.owner), scope), f.history.revoke(f.actor(f.guest), scope),
      recaps.get(f.actor(f.guest), scope)]);
    assert.equal(await f.count(scope), 0);
  }
});

test("deleting an account removes both people's drafts, even while one is being created", options, async t => {
  const f = await fixture(t);
  const recaps = await f.store.openPublicRecapDrafts({ history: f.history });
  const scopes = [await f.call(), await f.call(), await f.call()];
  assert.ok(await recaps.get(f.actor(f.owner), scopes[0]));
  assert.ok(await recaps.get(f.actor(f.guest), scopes[0]));
  assert.equal(await f.count(scopes[0]), 2);
  const [, removed] = await Promise.all([recaps.get(f.actor(f.guest), scopes[1]), f.owner.remove(),
    recaps.get(f.actor(f.guest), scopes[2])]);
  assert.equal(removed, true);
  for (const scope of scopes) assert.equal(await f.count(scope), 0);
  assert.equal(await recaps.get(f.actor(f.guest), scopes[1]), null);
});
