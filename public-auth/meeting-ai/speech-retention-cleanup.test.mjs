import test from "node:test";
import assert from "node:assert/strict";
import { purgeExpiredSpeech } from "./speech-retention-cleanup.mjs";

test("bounded sweep deletes expired transcript payloads but preserves terminal and current records", async () => {
  const states = new Map([
    ["first", { _id: "first", active: false, version: 8, finalized: { expiresAt: 1, segments: ["synthetic"] } }],
    ["future", { _id: "future", active: false, version: 4, finalized: { expiresAt: 100, segments: ["synthetic"] } }],
    ["active", { _id: "active", active: true, version: 4, finalized: { expiresAt: 1, segments: ["synthetic"] } }],
    ["raced", { _id: "raced", active: false, version: 2, finalized: { expiresAt: 2, segments: ["synthetic"] } }],
    ["later", { _id: "later", active: false, version: 3, finalized: { expiresAt: 3, segments: ["synthetic"] } }],
  ]);
  const collection = {
    find(filter, options) {
      assert.deepEqual(options.projection, { _id: 1, version: 1 });
      const candidates = [...states.values()].filter(v => v.active === filter.active &&
        v.finalized?.expiresAt <= filter["finalized.expiresAt"].$lte);
      const cursor = {
        sort(spec) {
          assert.deepEqual(spec, { "finalized.expiresAt": 1, _id: 1 });
          candidates.sort((a, b) => a.finalized.expiresAt - b.finalized.expiresAt);
          return cursor;
        },
        limit(n) { candidates.splice(n); return cursor; },
        async toArray() {
          const copied = candidates.map(({ _id, version }) => ({ _id, version }));
          // A concurrent revocation removed this payload after the read.
          delete states.get("raced").finalized;
          states.get("raced").version += 1;
          return copied;
        },
      };
      return cursor;
    },
    async updateOne(filter, update) {
      const state = states.get(filter._id);
      assert.deepEqual(update, { $unset: { finalized: "" }, $inc: { version: 1 } });
      if (state.active !== filter.active || state.version !== filter.version ||
          !(state.finalized?.expiresAt <= filter["finalized.expiresAt"].$lte)) return { modifiedCount: 0 };
      delete state.finalized;
      state.version += 1;
      return { modifiedCount: 1 };
    },
  };
  assert.deepEqual(await purgeExpiredSpeech(collection, { now: 10, limit: 2 }), { checked: 2, removed: 1 });
  assert.deepEqual(states.get("first"), { _id: "first", active: false, version: 9 });
  assert.equal(states.get("future").finalized.expiresAt, 100);
  assert.equal(states.get("active").active, true);
  assert.equal(states.get("raced").version, 3);
  assert.ok(states.get("later").finalized);
  assert.deepEqual(await purgeExpiredSpeech(collection, { now: 10, limit: 2 }), { checked: 1, removed: 1 });
  assert.deepEqual(await purgeExpiredSpeech(collection, { now: 10, limit: 2 }), { checked: 0, removed: 0 });
  await assert.rejects(purgeExpiredSpeech(collection, { now: 10, limit: 1000 }), /bounds/);
});
