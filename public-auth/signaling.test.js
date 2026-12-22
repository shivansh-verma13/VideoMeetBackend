import test from "node:test";
import assert from "node:assert/strict";
import { registerCallSignaling } from "./signaling.js";
import { createCallRooms } from "./call-rooms.js";

function fixture(config) {
  const sockets = new Map();
  let connect;
  registerCallSignaling({
    sockets: { sockets },
    on: (_, handler) => { connect = handler; },
    to: (id) => ({ emit: (...event) => sockets.get(id)?.events.push(event) }),
  }, config);
  const make = (id) => {
    const handlers = new Map();
    const events = [];
    const client = {
      id, events, connected: true,
      emit: (...event) => events.push(event),
      on: (event, fn) => handlers.set(event, fn),
      send: (event, ...args) => handlers.get(event)(...args),
      disconnect: () => { client.connected = false; sockets.delete(id); handlers.get("disconnect")(); },
      count: (name) => events.filter(([event]) => name === event).length,
    };
    sockets.set(id, client);
    connect(client);
    return client;
  };
  return { a: make("a"), b: make("b"), c: make("c"), make };
}

async function offer(from, to, callId) {
  let reply;
  await from.send("calluser", { userToCall: to.id, callId, signalData: { type: "offer" } }, (r) => { reply = r; });
  return reply.ok;
}

test("two calls without reconnect; a third client leaving does not end the call", async () => {
  const { a, b, c } = fixture();
  assert.equal(await offer(a, b, "one"), true);
  b.send("answercall", { callId: "one", signal: { type: "answer" } });
  c.disconnect();
  assert.equal(a.count("callended"), 0);
  assert.equal(b.count("callended"), 0);
  b.send("endcall", { callId: "one" });
  assert.equal(a.count("callended"), 1);
  assert.equal(b.count("callended"), 1);
  assert.equal(await offer(b, a, "two"), true);
  a.send("answercall", { callId: "two", signal: { type: "answer" } });
  b.send("endcall", { callId: "one" });
  assert.equal(b.count("callaccepted"), 1);
  assert.equal(a.count("callended"), 1);
  a.send("endcall", { callId: "two" });
  assert.equal(b.count("callended"), 2);
});

test("unrelated clients cannot modify a call; participant disconnect releases the survivor", async () => {
  const { a, b, c, make } = fixture();
  assert.equal(await offer(a, b, "one"), true);
  assert.equal(await offer(c, a, "other"), false);
  c.send("endcall", { callId: "one" });
  assert.equal(a.count("callended"), 0);
  b.disconnect();
  assert.equal(a.count("callended"), 1);
  const reconnected = make("b-new");
  assert.equal(await offer(reconnected, a, "two"), true);
});

test("an unanswered call expires and both clients can dial again", async () => {
  const { a, b } = fixture({ offerTimeoutMs: 15 });
  assert.equal(await offer(a, b, "unanswered"), true);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(a.count("callended"), 1);
  assert.equal(b.count("callended"), 1);
  assert.equal(await offer(b, a, "new-call"), true);
  b.send("endcall", { callId: "new-call" });
});

test("shorter server lease governs both users, outlives the offer timer, and ends an idle accepted call once", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const leases = new Map([["a", 11_000], ["b", 10_600], ["c", null]]);
  const { a, b, c } = fixture({ now: Date.now, offerTimeoutMs: 200,
    getSharedDeadline: (caller, callee) => {
      const left = leases.get(caller.id), right = leases.get(callee.id);
      return left && right ? Math.min(left, right) : null;
    },
  });
  assert.equal(await offer(c, a, "missing"), false);
  let ack;
  await a.send("calluser", { userToCall:b.id, callId:"bounded", signalData:{type:"offer"}, expiresAt:90_000 },
    payload => { ack = payload; });
  assert.deepEqual(ack, {ok:true, expiresAt:10_600});
  assert.equal(b.events.find(([name]) => name === "calluser")[1].expiresAt, 10_600);
  b.send("answercall", {callId:"bounded", signal:{type:"answer"}, expiresAt:95_000});
  assert.deepEqual(a.events.find(([name]) => name === "callaccepted")[1], {
    callId:"bounded", signal:{type:"answer"}, expiresAt:10_600,
  });
  leases.set("b", 15_000); // Recheckout never extends a call already in progress.
  t.mock.timers.tick(599);
  assert.equal(a.count("callended"), 0);
  assert.equal(b.count("callended"), 0);
  t.mock.timers.tick(1);
  for (const client of [a, b]) {
    assert.deepEqual(client.events.filter(([name]) => name === "callended"),
      [["callended", { callId:"bounded", reason:"expired" }]]);
  }
  b.send("answercall", {callId:"bounded", signal:{type:"answer"}});
  b.send("endcall", {callId:"bounded"});
  assert.equal(a.count("callaccepted"), 1);
  assert.equal(await offer(b, a, "fresh"), true);
  b.send("endcall", {callId:"fresh"});
  t.mock.timers.tick(800);
  assert.deepEqual(a.events.at(-1), ["callended", {callId:"fresh"}]);
});

test("an answer at the shared expiry is refused even before the scheduled timeout callback", async () => {
  let clock = 10_000;
  const { a, b } = fixture({ now: () => clock, getSharedDeadline: () => 10_500 });
  assert.equal(await offer(a, b, "too-late"), true);
  clock = 10_500;
  b.send("answercall", {callId:"too-late", signal:{type:"answer"}});
  assert.equal(a.count("callaccepted"), 0);
  assert.deepEqual(a.events.at(-1), ["callended", {callId:"too-late",reason:"expired"}]);
  assert.equal(await offer(a, b, "expired-lease"), false);
});

// ---- Call links (rooms) -------------------------------------------------

function roomFixture(config = {}, roomOptions = {}) {
  const sockets = new Map();
  let connect;
  const rooms = createCallRooms({ now: config.now ?? Date.now, ...roomOptions });
  const closed = [], accepted = [];
  const api = registerCallSignaling({
    sockets: { sockets },
    on: (_, handler) => { connect = handler; },
    to: (id) => ({ emit: (...event) => sockets.get(id)?.events.push(event) }),
  }, {
    rooms, onCallClosed: (call, disposition) => closed.push([call, disposition]),
    onCallAccepted: call => accepted.push(call), ...config,
  });
  const make = (id, userId, username = "fictional-" + userId) => {
    const handlers = new Map();
    const events = [];
    const client = {
      id, events, connected: true, data: { userId, username },
      emit: (...event) => events.push(event),
      on: (event, fn) => handlers.set(event, fn),
      send: (event, ...args) => handlers.get(event)(...args),
      disconnect: () => {
        if (!sockets.has(id)) return;
        client.connected = false; sockets.delete(id); handlers.get("disconnect")();
      },
      vanish: () => { client.connected = false; }, // Network drop the server has not noticed yet.
      named: (name) => events.filter(([event]) => name === event).map(([, payload]) => payload),
    };
    sockets.set(id, client);
    connect(client);
    return client;
  };
  const join = (client, callId, extra = {}) =>
    new Promise(resolve => client.send("joinroom", { callId, ...extra }, resolve));
  const ring = (client, data) => new Promise(resolve => client.send("calluser", data, resolve));
  return { rooms, api, make, join, ring, closed, accepted };
}

const unavailable = { ok: false, reason: "unavailable" };

async function seated(config, roomOptions) {
  const f = roomFixture(config, roomOptions);
  const { callId, expiresAt } = await f.rooms.create({ id: "host", username: "fictional-host" });
  const host = f.make("h1", "host"), guest = f.make("g1", "guest"), outsider = f.make("o1", "outsider");
  return { ...f, callId, expiresAt, host, guest, outsider };
}

test("joinroom acks: host first, guest second, presence only to the other seat", async () => {
  const { join, callId, expiresAt, host, guest, outsider } = await seated();
  const hostAck = await join(host, callId);
  assert.equal(typeof hostAck.resume, "string");
  assert.deepEqual({ ...hostAck, resume: "x" }, { ok: true, role: "host", expiresAt, peer: null, resume: "x" });
  const guestAck = await join(guest, callId);
  assert.deepEqual({ ...guestAck, resume: "x" },
    { ok: true, role: "guest", expiresAt, peer: { name: "fictional-host", present: true }, resume: "x" });
  assert.deepEqual(host.named("roompeer"), [{ callId, name: "fictional-guest", present: true }]);
  assert.deepEqual(guest.named("roompeer"), []);
  assert.deepEqual(await join(outsider, callId), unavailable);
  assert.deepEqual(host.named("roompeer").length, 1, "an outsider's attempt is invisible to the seats");
  assert.deepEqual(outsider.named("roompeer"), []);
  const again = await join(host, callId);
  assert.equal(again.ok, true, "joining the same link twice on one socket is idempotent");
  assert.equal(again.resume, hostAck.resume);
  assert.equal(host.named("roompeer").length, 1);
});

test("unknown, malformed, expired, revoked and full links all answer the same 'unavailable'", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 50_000 });
  const f = roomFixture({ now: Date.now });
  const hostUser = { id: "host", username: "h" };
  const full = await f.rooms.create(hostUser);
  const revoked = await f.rooms.create(hostUser);
  const expiring = await f.rooms.create(hostUser);
  const [g, o] = [f.make("g", "guest"), f.make("o", "outsider")];
  assert.equal((await f.join(g, full.callId)).ok, true);
  assert.equal(f.api.closeRoom(revoked.callId, "host"), true);
  t.mock.timers.tick(7_200_000);
  for (const bad of [full.callId, revoked.callId, expiring.callId, "Z".repeat(22), "short", 7, null]) {
    assert.deepEqual(await f.join(o, bad), unavailable);
  }
  const noPayload = await new Promise(resolve => o.send("joinroom", undefined, resolve));
  assert.deepEqual(noPayload, unavailable);
});

test("calluser{room}: the server picks the target, ignores userToCall and the client name", async () => {
  const { join, ring, callId, expiresAt, host, guest, outsider, accepted } = await seated();
  await join(host, callId);
  await join(guest, callId);
  const ack = await ring(guest, {
    callId: "attempt-1", room: callId, userToCall: outsider.id, signalData: { type: "offer" }, name: "Spoofed",
  });
  assert.deepEqual(ack, { ok: true, expiresAt });
  assert.deepEqual(outsider.named("calluser"), []);
  assert.deepEqual(host.named("calluser"), [{
    callId: "attempt-1", signal: { type: "offer" }, from: guest.id, name: "fictional-guest", expiresAt, room: callId,
  }]);
  host.send("answercall", { callId: "attempt-1", signal: { type: "answer" } });
  assert.deepEqual(guest.named("callaccepted"), [{ callId: "attempt-1", signal: { type: "answer" }, expiresAt }]);
  assert.equal(accepted[0].hostUserId, "host");
  assert.equal(accepted[0].guestUserId, "guest");
  assert.equal(accepted[0].expiresAt, expiresAt);
  assert.deepEqual(await ring(guest, { callId: "attempt-2", room: callId, signalData: {} }),
    { ok: false, reason: "busy" }, "1:1: no second call while one is active");
});

test("calluser{room} refuses absent peers, the host dialing, outsiders and mismatched links", async () => {
  const { rooms, join, ring, callId, host, guest, outsider } = await seated();
  const offer = (room, id = "a") => ({ callId: id, room, signalData: { type: "offer" } });
  assert.deepEqual(await ring(guest, offer(callId)), unavailable, "must join before ringing");
  await join(guest, callId);
  assert.deepEqual(await ring(guest, offer(callId)), { ok: false, reason: "peer_absent" });
  await join(host, callId);
  assert.deepEqual(await ring(host, offer(callId)), { ok: false, reason: "host_answers" });
  assert.deepEqual(await ring(outsider, offer(callId)), unavailable);
  const other = await rooms.create({ id: "host", username: "h" });
  assert.deepEqual(await ring(guest, offer(other.callId)), unavailable);
  assert.deepEqual(await ring(guest, offer("bad")), unavailable);
  assert.deepEqual(await ring(guest, { room: callId, signalData: {} }), unavailable);
  assert.deepEqual(await ring(guest, { callId: "a", room: callId }), unavailable);
  assert.deepEqual(host.named("calluser"), []);
});

test("legacy socket-ID calls cannot reach or come from sockets seated in a link", async () => {
  const { join, ring, callId, host, guest, outsider } = await seated();
  await join(host, callId);
  const legacy = (from, to) => ring(from, { callId: "x", userToCall: to.id, signalData: { type: "offer" } });
  assert.deepEqual(await legacy(outsider, host), { ok: false });
  assert.deepEqual(await legacy(host, outsider), { ok: false });
  assert.deepEqual(await legacy(outsider, guest), { ok: true }, "the legacy path still works off-link");
  assert.deepEqual(host.named("calluser"), []);
});

test("disconnect reports absence to the peer; a second tab is busy; the seat frees on leave", async () => {
  const { make, join, callId, host, guest } = await seated();
  await join(host, callId);
  await join(guest, callId);
  const secondTab = make("g2", "guest");
  assert.deepEqual(await join(secondTab, callId), { ok: false, reason: "busy" });
  guest.disconnect();
  assert.deepEqual(host.named("roompeer").at(-1), { callId, name: "fictional-guest", present: false });
  const rejoined = await join(secondTab, callId);
  assert.equal(rejoined.ok, true);
  assert.equal(rejoined.role, "guest");
  assert.deepEqual(host.named("roompeer").at(-1), { callId, name: "fictional-guest", present: true });
  host.disconnect();
  assert.deepEqual(secondTab.named("roompeer").at(-1), { callId, name: "fictional-host", present: false });
  const back = make("h2", "host");
  assert.deepEqual((await join(back, callId)).peer, { name: "fictional-guest", present: true });
});

test("fast reconnect: a vanished socket's seat is taken over and its late disconnect is ignored", async () => {
  const { make, join, callId, host, guest } = await seated();
  await join(host, callId);
  await join(guest, callId);
  guest.vanish();
  const fresh = make("g2", "guest");
  assert.equal((await join(fresh, callId)).ok, true);
  const before = host.named("roompeer").length;
  guest.disconnect(); // The server finally notices the old socket.
  assert.equal(host.named("roompeer").length, before, "no false 'left' after the seat moved");
  assert.equal(host.named("roompeer").every(p => p.present), true);
});

test("fast reconnect: the resume token takes over a still-open socket; other tabs stay busy", async () => {
  const { make, join, ring, callId, host, guest, closed } = await seated();
  await join(host, callId);
  const first = await join(guest, callId);
  await ring(guest, { callId: "c1", room: callId, signalData: { type: "offer" } });
  host.send("answercall", { callId: "c1", signal: { type: "answer" } });
  const tab = make("g2", "guest");
  assert.deepEqual(await join(tab, callId, { resume: "wrong-token" }), { ok: false, reason: "busy" });
  const resumed = await join(tab, callId, { resume: first.resume });
  assert.equal(resumed.ok, true);
  assert.notEqual(resumed.resume, first.resume, "tokens rotate on every takeover");
  assert.deepEqual(guest.named("roomclosed"), [{ callId, reason: "replaced" }]);
  assert.deepEqual(host.named("callended"), [{ callId: "c1" }], "the old socket's call ends");
  assert.equal(closed.length, 1);
  assert.deepEqual(await join(guest, callId, { resume: first.resume }), { ok: false, reason: "busy" });
  assert.deepEqual(await ring(tab, { callId: "c2", room: callId, signalData: { type: "offer" } }),
    { ok: true, expiresAt: resumed.expiresAt });
});

test("closeRoom: only the host; seats get roomclosed and the active call ends as a hang-up", async () => {
  const { api, join, ring, callId, host, guest, outsider, closed } = await seated();
  await join(host, callId);
  await join(guest, callId);
  await ring(guest, { callId: "c1", room: callId, signalData: { type: "offer" } });
  host.send("answercall", { callId: "c1", signal: { type: "answer" } });
  assert.equal(api.closeRoom(callId, "guest"), false);
  assert.equal(api.closeRoom(callId, "outsider"), false);
  assert.equal(api.closeRoom("not-a-link", "host"), false);
  assert.equal(api.closeRoom(callId, "host"), true);
  for (const client of [host, guest]) {
    assert.deepEqual(client.named("roomclosed"), [{ callId, reason: "ended" }]);
    assert.deepEqual(client.named("callended"), [{ callId: "c1" }]);
  }
  assert.equal(closed[0][1], "hangup");
  assert.deepEqual(outsider.named("roomclosed"), []);
  assert.deepEqual(await join(guest, callId), unavailable);
  assert.equal(api.closeRoom(callId, "host"), false);
  guest.disconnect();
  assert.deepEqual(host.named("roompeer").filter(p => !p.present), [], "no presence after close");
});

test("link expiry closes the room and ends the call exactly once with reason 'expired'", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
  const { join, ring, callId, expiresAt, host, guest, closed } = await seated({ now: Date.now }, { ttlMs: 60_000 });
  assert.equal(expiresAt, 70_000);
  await join(host, callId);
  await join(guest, callId);
  assert.deepEqual(await ring(guest, { callId: "c1", room: callId, signalData: { type: "offer" } }),
    { ok: true, expiresAt: 70_000 });
  host.send("answercall", { callId: "c1", signal: { type: "answer" } });
  t.mock.timers.tick(59_999);
  assert.deepEqual(host.named("roomclosed"), []);
  t.mock.timers.tick(1);
  for (const client of [host, guest]) {
    assert.deepEqual(client.named("callended"), [{ callId: "c1", reason: "expired" }]);
    assert.deepEqual(client.named("roomclosed"), [{ callId, reason: "expired" }]);
  }
  assert.equal(closed.length, 1);
  assert.equal(closed[0][1], undefined, "expiry is not a deliberate hang-up");
  assert.deepEqual(await join(guest, callId), unavailable);
});

test("a shorter shared deadline bounds a room call; an invalid one refuses it", async () => {
  let deadline = Date.now() + 1000;
  const { join, ring, callId, host, guest } = await seated({ getSharedDeadline: () => deadline });
  await join(host, callId);
  await join(guest, callId);
  assert.deepEqual(await ring(guest, { callId: "c1", room: callId, signalData: {} }), { ok: true, expiresAt: deadline });
  guest.send("endcall", { callId: "c1" });
  deadline = null;
  assert.deepEqual(await ring(guest, { callId: "c2", room: callId, signalData: {} }), unavailable);
});

test("eligibility is checked on join and on both sockets before ringing", async () => {
  const banned = new Set();
  const { join, ring, callId, host, guest } = await seated({ isEligible: s => !banned.has(s.id) });
  banned.add(guest.id);
  assert.deepEqual(await join(guest, callId), unavailable);
  banned.clear();
  await join(guest, callId);
  await join(host, callId);
  banned.add(host.id);
  assert.deepEqual(await ring(guest, { callId: "c1", room: callId, signalData: {} }), unavailable);
  assert.deepEqual(host.named("calluser"), []);
});

test("concurrent joins: one guest seat for two accounts, one socket per seat for two tabs", async () => {
  const gates = [];
  const f = roomFixture({ isEligible: () => new Promise(resolve => gates.push(resolve)) });
  const { callId } = await f.rooms.create({ id: "host", username: "h" });
  const [x, y, tab1, tab2] = [f.make("x", "acct-x"), f.make("y", "acct-y"), f.make("t1", "host"), f.make("t2", "host")];
  const pending = [f.join(x, callId), f.join(y, callId), f.join(tab1, callId), f.join(tab2, callId)];
  await new Promise(resolve => setImmediate(resolve));
  for (const open of gates.reverse()) open(true);
  const [ax, ay, a1, a2] = await Promise.all(pending);
  assert.deepEqual([ax.ok, ay.ok].sort(), [false, true]);
  assert.deepEqual([ax, ay].find(r => !r.ok), unavailable);
  assert.deepEqual([a1.ok, a2.ok].sort(), [false, true]);
  assert.deepEqual([a1, a2].find(r => !r.ok), { ok: false, reason: "busy" });
});

test("a socket that fails 10 joins is disconnected; a socket leaving mid-join takes no seat", async () => {
  const { join, outsider } = await seated();
  for (let i = 0; i < 9; i++) assert.deepEqual(await join(outsider, "Q".repeat(22)), unavailable);
  assert.equal(outsider.connected, true);
  await join(outsider, "Q".repeat(22));
  assert.equal(outsider.connected, false);
  const gate = [];
  const f = roomFixture({ isEligible: () => new Promise(resolve => gate.push(resolve)) });
  const made = await f.rooms.create({ id: "host", username: "h" });
  const leaving = f.make("l1", "host");
  const pending = f.join(leaving, made.callId);
  await new Promise(resolve => setImmediate(resolve));
  leaving.connected = false;
  gate[0](true);
  assert.deepEqual(await pending, unavailable);
  const { key } = f.rooms.claim(made.callId, { id: "host", username: "h" });
  assert.equal(f.rooms.seatSocket(key, "host"), null);
});
