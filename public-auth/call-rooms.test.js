import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createCallRooms, isCallId } from "./call-rooms.js";

const host = { id: "host-account", username: "fictional-host" };
const guest = { id: "guest-account", username: "fictional-guest" };
const third = { id: "third-account", username: "fictional-third" };

function clocked(options = {}) {
  let time = 1_000_000;
  const rooms = createCallRooms({ now: () => time, ...options });
  return { rooms, advance: ms => { time += ms; }, at: () => time };
}

test("link IDs are unique 22-char base64url values and only their hash is stored", async () => {
  const { rooms, at } = clocked({ maxActivePerHost: 100 });
  const ids = new Set();
  for (let i = 0; i < 50; i++) {
    const made = await rooms.create({ id: "host-" + (i % 10), username: "h" });
    assert.equal(made.status, 201);
    assert.match(made.callId, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(made.expiresAt, at() + 7_200_000);
    ids.add(made.callId);
  }
  assert.equal(ids.size, 50);
  const one = [...ids][0];
  // The raw ID never appears in anything the registry returns; its key is the hash.
  const claim = rooms.claim(one, { id: "host-0", username: "h" });
  assert.notEqual(claim.key, one);
  assert.equal(claim.key, createHash("sha256").update(one).digest("base64url"));
  assert.equal(JSON.stringify(claim).includes(one), false);
});

test("host and first other account take the seats; a third account and bad IDs get null", async () => {
  const { rooms } = clocked();
  const { callId, expiresAt } = await rooms.create(host);
  const hostSeat = rooms.claim(callId, host);
  assert.deepEqual({ ...hostSeat, key: undefined }, { key: undefined, role: "host", expiresAt, peer: null });
  const guestSeat = rooms.claim(callId, guest);
  assert.equal(guestSeat.role, "guest");
  assert.deepEqual(guestSeat.peer, { name: "fictional-host", present: false });
  assert.equal(guestSeat.key, hostSeat.key);
  assert.equal(rooms.claim(callId, third), null);
  assert.equal(rooms.claim(callId, guest).role, "guest", "the same account reclaims its seat");
  assert.deepEqual(rooms.claim(callId, host).peer, { name: "fictional-guest", present: false });
  for (const bad of ["", "short", callId + "x", callId.slice(0, 21) + "!", null, 42, { callId }]) {
    assert.equal(rooms.claim(bad, guest), null);
  }
  assert.equal(rooms.claim("A".repeat(22), guest), null, "unknown IDs look the same as full rooms");
  assert.equal(rooms.claim(callId, { id: "", username: "x" }), null);
  assert.equal(rooms.claim(callId, null), null);
  assert.equal(isCallId(callId), true);
});

test("one live socket per seat; presence and peer lookup follow attach/detach", async () => {
  const { rooms } = clocked();
  const { callId } = await rooms.create(host);
  const { key } = rooms.claim(callId, host);
  assert.equal(rooms.attach(key, host.id, "h1"), true);
  assert.equal(rooms.attach(key, host.id, "h1"), true, "re-attaching the same socket is idempotent");
  assert.equal(rooms.attach(key, host.id, "h2"), false, "a second tab is busy");
  assert.equal(rooms.attach(key, guest.id, "g1"), false, "no seat before claim");
  assert.equal(rooms.claim(callId, guest).peer.present, true);
  assert.equal(rooms.attach(key, guest.id, "g1"), true);
  assert.equal(rooms.attach(key, third.id, "t1"), false);
  assert.equal(rooms.peerSocket(key, host.id), "g1");
  assert.equal(rooms.peerSocket(key, guest.id), "h1");
  assert.equal(rooms.peerSocket(key, third.id), null);
  assert.equal(rooms.seatSocket(key, host.id), "h1");
  assert.equal(rooms.detach(key, host.id, "stale"), false, "a stale socket cannot clear a newer seat");
  assert.equal(rooms.peerSocket(key, guest.id), "h1");
  assert.equal(rooms.attach(key, host.id, "h2", { replace: true }), true);
  assert.equal(rooms.detach(key, host.id, "h1"), false);
  assert.equal(rooms.detach(key, host.id, "h2"), true);
  assert.equal(rooms.peerSocket(key, guest.id), null);
  assert.equal(rooms.attach(key, host.id, ""), false);
});

test("links expire after the TTL and are then indistinguishable from unknown links", async () => {
  const { rooms, advance } = clocked();
  const { callId, expiresAt } = await rooms.create(host);
  const { key } = rooms.claim(callId, host);
  rooms.attach(key, host.id, "h1");
  assert.deepEqual(rooms.room(key), { hostId: host.id, guestId: null, expiresAt, revoked: false });
  advance(7_200_000 - 1);
  assert.notEqual(rooms.claim(callId, guest), null);
  advance(1);
  assert.equal(rooms.claim(callId, guest), null);
  assert.equal(rooms.claim(callId, host), null);
  assert.equal(rooms.room(key), null);
  assert.equal(rooms.attach(key, host.id, "h1"), false);
  assert.equal(rooms.peerSocket(key, host.id), null);
  assert.equal(rooms.revoke(callId, host.id), null);
});

test("sweep drops expired rooms and reports their seated sockets", async () => {
  const { rooms, advance } = clocked({ ttlMs: 1000 });
  const first = await rooms.create(host);
  const { key } = rooms.claim(first.callId, host);
  rooms.attach(key, host.id, "h1");
  advance(500);
  const second = await rooms.create(host);
  advance(500);
  assert.deepEqual(rooms.sweep(), [{ key, socketIds: ["h1"] }]);
  assert.equal(rooms.size, 1);
  assert.notEqual(rooms.claim(second.callId, host), null);
  assert.deepEqual(rooms.sweep(), []);
});

test("only the host can revoke; others get the same null as an unknown link", async () => {
  const { rooms } = clocked();
  const { callId } = await rooms.create(host);
  const { key } = rooms.claim(callId, host);
  rooms.claim(callId, guest);
  rooms.attach(key, host.id, "h1");
  rooms.attach(key, guest.id, "g1");
  assert.equal(rooms.revoke(callId, guest.id), null);
  assert.equal(rooms.revoke(callId, third.id), null);
  assert.equal(rooms.revoke("not-a-link", host.id), null);
  assert.deepEqual(rooms.revoke(callId, host.id), { key, socketIds: ["h1", "g1"] });
  assert.equal(rooms.revoke(callId, host.id), null);
  assert.equal(rooms.claim(callId, guest), null);
  assert.equal(rooms.room(key), null);
});

test("per-host cap of 3 active links frees up on expiry or revoke", async () => {
  const { rooms, advance } = clocked();
  const made = [];
  for (let i = 0; i < 3; i++) made.push(await rooms.create(host));
  assert.deepEqual(await rooms.create(host), { status: 429, code: "TRY_AGAIN_LATER" });
  assert.equal((await rooms.create(guest)).status, 201, "the cap is per host");
  rooms.revoke(made[0].callId, host.id);
  assert.equal((await rooms.create(host)).status, 201);
  assert.equal((await rooms.create(host)).status, 429);
  advance(7_200_000);
  assert.equal((await rooms.create(host)).status, 201);
});

test("global cap answers 503 and creation uses the hourly attempt budget", async () => {
  const calls = [];
  const budget = new Map();
  const { rooms } = clocked({
    maxRooms: 4, maxActivePerHost: 10,
    attempt: async (key, at, windowMs, limit) => {
      calls.push([key, at, windowMs, limit]);
      budget.set(key, (budget.get(key) ?? 0) + 1);
      return budget.get(key) <= 2;
    },
  });
  assert.equal((await rooms.create(host)).status, 201);
  assert.equal((await rooms.create(host)).status, 201);
  assert.deepEqual(await rooms.create(host), { status: 429, code: "TRY_AGAIN_LATER" });
  assert.deepEqual(calls[0], ["call-create:host-account", 1_000_000, 3_600_000, 20]);
  assert.equal((await rooms.create(guest)).status, 201);
  assert.equal((await rooms.create(guest)).status, 201);
  assert.deepEqual(await rooms.create(third), { status: 503, code: "calls_unavailable" });
  assert.equal(budget.has("call-create:third-account"), false, "a refused create does not spend budget");
});

test("a failing rate limiter fails closed; concurrent creates cannot overshoot the caps", async () => {
  const broken = createCallRooms({ attempt: async () => { throw new Error("store offline"); } });
  assert.deepEqual(await broken.create(host), { status: 503, code: "calls_unavailable" });
  assert.deepEqual(await broken.create(null), { status: 503, code: "calls_unavailable" });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const rooms = createCallRooms({ attempt: async () => { await gate; return true; } });
  const pending = Array.from({ length: 6 }, () => rooms.create(host));
  release();
  const statuses = (await Promise.all(pending)).map(r => r.status).sort();
  assert.deepEqual(statuses, [201, 201, 201, 429, 429, 429]);
  assert.equal(rooms.size, 3);
});

test("an ID generator that collides or misbehaves never yields a duplicate room", async () => {
  const fixed = "B".repeat(22);
  const rooms = createCallRooms({ newCallId: () => fixed });
  assert.equal((await rooms.create(host)).callId, fixed);
  assert.deepEqual(await rooms.create(guest), { status: 503, code: "calls_unavailable" });
  const bad = createCallRooms({ newCallId: () => "not valid" });
  assert.equal((await bad.create(host)).status, 503);
});
