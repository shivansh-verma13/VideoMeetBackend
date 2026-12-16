import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import test from "node:test";
import {BATON_MAX_BYTES, createPublicBaton} from "./public-baton.js";
import {createPublicCallPilot, configurePublicCallPilot} from "./public-call-pilot.js";

const project = "p_fictional-seat-project.1";
const secret = "fixture-used-only-by-unit-tests";
const original = 1_801_000_000_000;
function fixture(overrides = {}) {
  let now = original;
  const relay = createPublicBaton({
    project, secret, approvedPublicNoCard:true, verifiedLiveStop:true,
    snapshot:{project, plan:"FREE", limitBytes:BATON_MAX_BYTES, usedBytes:200_000_000,observedAt:original},
    now:()=>now, ...overrides,
  });
  return {relay, now:()=>now, advance:ms=>{now+=ms;}};
}
test("Baton mints distinct RFC-compatible signed credentials at identical timestamps and exposes only TURN", async () => {
  const {relay} = fixture();
  const [a,b] = await Promise.all([relay.issue({ttlMs:600_000}),relay.issue({ttlMs:600_000})]);
  assert.equal(a.iceTransportPolicy,"relay");
  const [first] = a.iceServers, [second] = b.iceServers;
  assert.match(first.username,/^1801000600:p_fictional-seat-project\.1:[a-f0-9]{32}$/);
  assert.notEqual(first.username,second.username);
  assert.notEqual(first.credential,second.credential);
  assert.equal(first.credential,createHmac("sha1",secret).update(first.username).digest("base64"));
  assert.deepEqual(first.urls,[
    "turn:global.turn.getbaton.io:3478?transport=udp",
    "turn:global.turn.getbaton.io:3478?transport=tcp",
    "turns:global.turn.getbaton.io:443?transport=tcp",
  ]);
});
test("requires separate public no-card consent, verified active stop and same-project free usage; reject drift", async () => {
  for (const [field,value] of [
    ["approvedPublicNoCard",false], ["verifiedLiveStop",false],["project","prefix.1"],
    ["snapshot",{project:"p_another.1",plan:"FREE",limitBytes:BATON_MAX_BYTES,usedBytes:0,observedAt:original}],
    ["snapshot",{project,plan:"GROWTH",limitBytes:BATON_MAX_BYTES,usedBytes:0,observedAt:original}],
  ]) assert.throws(()=>fixture({[field]:value}),/Public Baton relay not verified/);
  const gone = fixture({snapshot:{project,plan:"FREE",limitBytes:BATON_MAX_BYTES,usedBytes:BATON_MAX_BYTES+1,observedAt:original}});
  assert.deepEqual(await gone.relay.readUsage(),{hardCapVerified:true,availableBytes:0});
});
test("fresh verified quota may be read locally; stale snapshot disables advertising and refuses even same-account retry", async () => {
  const f = fixture(), pilot = createPublicCallPilot({provider:f.relay,ledger:{reserve:async()=>true},now:f.now});
  const user = {id:"fictional-user"};
  f.advance(7*60_000);
  const scoped = await pilot.checkout(user,{consented:true});
  assert.equal(scoped.status,200);
  assert.equal(scoped.expiresAt,original+15*60_000);
  f.advance(3*60_000+1000);
  assert.equal(pilot.isAvailable(),false);
  assert.equal((await pilot.checkout(user,{consented:true})).status,503);
  await assert.rejects(f.relay.readUsage());
  await assert.rejects(f.relay.issue({ttlMs:600_000}));
  f.advance(5*60_000);
  assert.equal(pilot.canSignal(user.id),false);
});
test("production constructor defaults to off and does not open a database ledger on missing verified stop", async () => {
  const env = {
    VIDEOMEET_PUBLIC_CALL_PILOT:"true", VIDEOMEET_PUBLIC_RELAY_FREE_ISOLATED:"true",
    VIDEOMEET_PUBLIC_RELAY_PROVIDER:"baton", VIDEOMEET_PUBLIC_RELAY_BATON_PROJECT:project,
    VIDEOMEET_PUBLIC_RELAY_BATON_SECRET:secret, VIDEOMEET_PUBLIC_RELAY_BATON_APPROVED_PUBLIC_NOCARD:"true",
    VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT:JSON.stringify({
      project,plan:"FREE",limitBytes:BATON_MAX_BYTES,usedBytes:0,observedAt:Date.now(),
    }),
  };
  await assert.rejects(configurePublicCallPilot({
    env, config:{auth:{secure:true,mongoMode:"public"}},
    authStore:{openPublicRelayLedger:async()=>assert.fail("unverified setting must not open ledger")},
  }),/Public Baton relay not verified/);
});
