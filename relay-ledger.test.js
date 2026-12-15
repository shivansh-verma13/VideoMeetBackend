import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { MongoClient } from "mongodb";
import { createRelayBudget } from "./relay-budget.js";
import { openRelayLedger } from "./relay-ledger.js";

const uri = process.env.VIDEOMEET_TEST_MONGODB_URI;
test("Mongo ledger shares quota across connections and survives a policy restart", {skip: !uri}, async () => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+[/?]/, "Use only a loopback fixture");
  const left = new MongoClient(uri), right = new MongoClient(uri);
  const dbName = `relay_fixture_${randomUUID()}`;
  await Promise.all([left.connect(), right.connect()]);
  const opts = ledger => ({
    ledger, isInvited: async () => true,
    readUsage: async () => ({hardCapVerified:true, availableBytes: 70}),
    headroomBytes: 20, reservationBytes: 30, maxActive: 2,
    issue: async () => ({iceTransportPolicy:"relay", iceServers:[{urls:"turns:fictional.invalid"}]}),
  });
  const collection = client => client.db(dbName).collection("reservations");
  const budget = "fictional-beta";
  try {
    const [a,b] = await Promise.all([openRelayLedger(collection(left),budget),openRelayLedger(collection(right),budget)]);
    const results = await Promise.all([
      createRelayBudget(opts(a))({id:"fictional-a"}),
      createRelayBudget(opts(b))({id:"fictional-b"}),
    ]);
    assert.deepEqual(results.map(x => x.status).sort(), [200,429]);
    await left.close();
    const fresh = createRelayBudget(opts(await openRelayLedger(collection(right),budget)));
    assert.equal((await fresh({id:"fictional-c"})).code, "beta_at_capacity");
    const stored = await collection(right).findOne({_id:budget});
    assert.equal(stored.leases.length, 1);
    assert.deepEqual(Object.keys(stored.leases[0]).sort(), ["account","until"]);
    const expiry = "expiry-fixture";
    const l = await openRelayLedger(collection(right), expiry);
    assert.equal(await l.reserve({userId:"fictional-d",slots:1,holdMs:25}), true);
    await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(await l.reserve({userId:"fictional-e",slots:1,holdMs:25}), true);
  } finally {
    await right.db(dbName).dropDatabase();
    await Promise.all([left.close(),right.close()]);
  }
});
