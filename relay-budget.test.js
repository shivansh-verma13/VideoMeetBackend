import assert from "node:assert/strict";
import test from "node:test";
import { createRelayBudget } from "./relay-budget.js";

const invited = id => ({id});
const config = n => ({iceTransportPolicy: "relay", iceServers: [
  {urls: ["turns:fictional.invalid:443"], username: `fixture-${n}`, credential: "not-a-secret"},
]});
function fixture({issue, readUsage} = {}) {
  let clock = 100, minted = 0, availableBytes = 60;
  return {
    request: createRelayBudget({
      now: () => clock, ttlMs: 1000, headroomBytes: 20, reservationBytes: 20,
      isInvited: async id => id.startsWith("invited-"),
      readUsage: readUsage ?? (async () => ({availableBytes, hardCapVerified:true})),
      issue: async opts => { minted++; return issue ? issue(opts) : config(minted); },
    }),
    minted: () => minted, setUsage: n => { availableBytes = n; },
    advance: n => { clock += n; },
  };
}
test("signed out and not invited never issue relay credentials", async () => {
  const f = fixture();
  assert.equal((await f.request(null)).status, 401);
  assert.equal((await f.request(invited("outsider"))).status, 403);
  assert.equal(f.minted(), 0);
});
test("two invitees receive distinct leases and retry reuses the first", async () => {
  const f = fixture();
  const a = await f.request(invited("invited-a"));
  const b = await f.request(invited("invited-b"));
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.notDeepEqual(a.config, b.config);
  assert.deepEqual(await f.request(invited("invited-a")), a);
  assert.equal((await f.request(invited("invited-c"))).code, "beta_at_capacity");
  assert.equal(f.minted(), 2);
});
test("low balance and missing hard cap fail closed", async () => {
  const f = fixture();
  f.setUsage(39);
  assert.equal((await f.request(invited("invited-a"))).code, "beta_data_limit");
  assert.equal(f.minted(), 0);
  const unknown = fixture({readUsage: async () => ({availableBytes: 60})});
  assert.equal((await unknown.request(invited("invited-a"))).code, "relay_unavailable");
  assert.equal(unknown.minted(), 0);
});
test("non-overlapping issuance, provider TTL, and expired lease replacement", async () => {
  let resolveIssue; let observedTtl;
  const wait = new Promise(resolve => { resolveIssue = resolve; });
  const f = fixture({issue: async ({ttlMs}) => { observedTtl = ttlMs; await wait; return config(1); }});
  const a = f.request(invited("invited-a"));
  assert.equal((await f.request(invited("invited-a"))).status, 429);
  resolveIssue();
  assert.equal((await a).expiresAt, 1100);
  assert.equal(observedTtl, 1000);
  f.advance(700);
  assert.equal((await f.request(invited("invited-a"))).code, "wait_for_relay_refresh");
  f.advance(300);
  assert.equal((await f.request(invited("invited-a"))).expiresAt, 2100);
  assert.equal(f.minted(), 2);
});
test("uncertain provider error does not leak details or retry issuance", async () => {
  const f = fixture({issue: async () => { throw Error("sensitive fixture detail"); }});
  const expected = {status:503, code:"relay_unavailable"};
  assert.deepEqual(await f.request(invited("invited-a")), expected);
  assert.deepEqual(await f.request(invited("invited-a")), expected);
  assert.equal(f.minted(), 1);
});
