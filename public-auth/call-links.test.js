import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { next, open, testServer } from "./server-test-support.js";

const HOUR = 3_600_000;
const create = (server, cookie, options) => server.api("POST", "/videomeet/calls", { cookie, ...options });
const join = (socket, callId, resume) => socket.timeout(4000).emitWithAck("joinroom", { callId, resume });
const dial = (socket, room, callId = "attempt-1", extra = {}) =>
  socket.timeout(4000).emitWithAck("calluser", { callId, room, signalData: { type: "offer" }, ...extra });

async function people(server, ...names) {
  return Promise.all(names.map(async name => {
    const cookie = await server.signup(name);
    const socket = server.client(cookie, { transports: ["websocket"] });
    await open(socket);
    return { name, cookie, socket };
  }));
}

test("creating a call link needs a session and this exact origin", async t => {
  const server = await testServer(t);
  const cookie = await server.signup("link-host");
  const anonymous = await create(server);
  assert.equal(anonymous.status, 401);
  assert.deepEqual(anonymous.body, { code: "sign_in_required" });
  assert.equal((await create(server, "videomeet_session=" + "a".repeat(64))).status, 401);
  assert.equal((await create(server, cookie, { from: "https://unrelated.example" })).status, 403);
  assert.equal((await create(server, cookie, { from: null })).status, 403);
  assert.equal((await create(server, cookie, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const before = Date.now();
  const made = await create(server, cookie);
  assert.equal(made.status, 201);
  assert.deepEqual(Object.keys(made.body).sort(), ["callId", "expiresAt"]);
  assert.match(made.body.callId, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(made.body.expiresAt >= before + 2 * HOUR - 1000 && made.body.expiresAt <= Date.now() + 2 * HOUR);
  assert.equal(made.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(server.origin + "/screening/live?call=" + made.body.callId)).headers.get("referrer-policy"), "same-origin");
});

test("host and guest meet through a link: presence, guest dials, host answers, a third account learns nothing", async t => {
  const server = await testServer(t);
  const [host, guest, third] = await people(server, "link-host", "link-guest", "link-third");
  const { callId, expiresAt } = (await create(server, host.cookie)).body;

  const hostSeat = await join(host.socket, callId);
  assert.deepEqual({ ...hostSeat, resume: "" }, { ok: true, role: "host", expiresAt, peer: null, resume: "" });
  assert.deepEqual(await dial(host.socket, callId), { ok: false, reason: "host_answers" });

  const arrived = next(host.socket, "roompeer");
  const guestSeat = await join(guest.socket, callId);
  assert.equal(guestSeat.role, "guest");
  assert.deepEqual(guestSeat.peer, { name: "link-host", present: true });
  assert.deepEqual((await arrived)[0], { callId, name: "link-guest", present: true });

  const unknown = await join(third.socket, "A".repeat(22));
  assert.deepEqual(await join(third.socket, callId), unknown);
  assert.deepEqual(unknown, { ok: false, reason: "unavailable" });
  assert.deepEqual(await dial(third.socket, callId), { ok: false, reason: "unavailable" });

  const leaked = [];
  third.socket.onAny((event, ...args) => leaked.push([event, args]));
  const ringing = next(host.socket, "calluser");
  assert.deepEqual(await dial(guest.socket, callId, "attempt-2", { userToCall: third.socket.id, name: "Someone else" }), { ok: true, expiresAt });
  const [offer] = await ringing;
  assert.equal(offer.name, "link-guest");
  assert.equal(offer.room, callId);
  assert.equal(offer.expiresAt, expiresAt);
  const accepted = next(guest.socket, "callaccepted");
  host.socket.emit("answercall", { callId: "attempt-2", signal: { type: "answer" } });
  assert.deepEqual((await accepted)[0], { callId: "attempt-2", signal: { type: "answer" }, expiresAt });

  const ended = next(host.socket, "callended");
  const left = next(host.socket, "roompeer");
  guest.socket.disconnect();
  assert.equal((await ended)[0].callId, "attempt-2");
  assert.deepEqual((await left)[0], { callId, name: "link-guest", present: false });
  assert.deepEqual(leaked, []);
});

test("a second tab of a seated account is busy, and the seat's own tab can take it back", async t => {
  const server = await testServer(t);
  const [host] = await people(server, "link-host");
  const { callId } = (await create(server, host.cookie)).body;
  const seat = await join(host.socket, callId);
  const tab = server.client(host.cookie, { transports: ["websocket"] });
  await open(tab);
  assert.deepEqual(await join(tab, callId), { ok: false, reason: "busy" });
  const replaced = next(host.socket, "roomclosed");
  assert.equal((await join(tab, callId, seat.resume)).ok, true);
  assert.deepEqual((await replaced)[0], { callId, reason: "replaced" });
});

test("only the host can close a link, and closing it ends the call for both", async t => {
  const server = await testServer(t);
  const [host, guest] = await people(server, "link-host", "link-guest");
  const { callId } = (await create(server, host.cookie)).body;
  const path = "/videomeet/calls/" + callId;
  await join(host.socket, callId);
  await join(guest.socket, callId);
  const ringing = next(host.socket, "calluser");
  await dial(guest.socket, callId);
  await ringing;
  const accepted = next(guest.socket, "callaccepted");
  host.socket.emit("answercall", { callId: "attempt-1", signal: { type: "answer" } });
  await accepted;

  assert.equal((await server.api("DELETE", path)).status, 401);
  assert.equal((await server.api("DELETE", path, { cookie: guest.cookie })).status, 404);
  assert.equal((await server.api("DELETE", path, { cookie: host.cookie, from: null })).status, 403);
  assert.equal((await server.api("DELETE", path, { cookie: host.cookie, from: "https://unrelated.example" })).status, 403);
  const events = [host, guest].flatMap(p => [next(p.socket, "callended"), next(p.socket, "roomclosed")]);
  assert.equal((await server.api("DELETE", path, { cookie: host.cookie })).status, 204);
  const [, hostClosed, , guestClosed] = await Promise.all(events);
  assert.deepEqual(hostClosed[0], { callId, reason: "ended" });
  assert.deepEqual(guestClosed[0], { callId, reason: "ended" });
  assert.equal((await server.api("DELETE", path, { cookie: host.cookie })).status, 404);
  assert.deepEqual(await join(guest.socket, callId), { ok: false, reason: "unavailable" });
});

test("a link stops working after two hours for new and seated people", async t => {
  const server = await testServer(t);
  const [host, guest] = await people(server, "link-host", "link-guest");
  const { callId } = (await create(server, host.cookie)).body;
  await join(host.socket, callId);
  server.advance(2 * HOUR - 1000);
  assert.equal((await join(guest.socket, callId)).ok, true);
  const closed = [host, guest].map(p => next(p.socket, "roomclosed"));
  server.advance(1000);
  for (const [event] of await Promise.all(closed)) assert.deepEqual(event, { callId, reason: "expired" });
  assert.deepEqual(await join(guest.socket, callId), { ok: false, reason: "unavailable" });
  assert.equal((await server.api("DELETE", "/videomeet/calls/" + callId, { cookie: host.cookie })).status, 404);
});

test("link creation is limited to 3 active and 20 per hour for each account", async t => {
  const server = await testServer(t);
  const first = await server.signup("link-first"), second = await server.signup("link-second");
  const links = [];
  for (let i = 0; i < 3; i++) links.push((await create(server, first)).body.callId);
  const fourth = await create(server, first);
  assert.equal(fourth.status, 429);
  assert.deepEqual(fourth.body, { code: "TRY_AGAIN_LATER" });
  assert.equal((await create(server, second)).status, 201);
  const close = id => server.api("DELETE", "/videomeet/calls/" + id, { cookie: first });
  for (const id of links) assert.equal((await close(id)).status, 204);
  for (let i = 3; i < 20; i++) {
    const made = await create(server, first);
    assert.equal(made.status, 201);
    await close(made.body.callId);
  }
  assert.equal((await create(server, first)).status, 429);
  server.advance(HOUR + 1);
  assert.equal((await create(server, first)).status, 201);
});

test("guessing links disconnects the socket", async t => {
  const server = await testServer(t);
  const [guesser] = await people(server, "link-guesser");
  const dropped = once(guesser.socket, "disconnect");
  for (let i = 0; i < 10; i++) guesser.socket.emit("joinroom", { callId: String(i).padStart(22, "A") });
  assert.equal((await dropped)[0], "io server disconnect");
});

test("signing out frees the seat and tells the other person", async t => {
  const server = await testServer(t);
  const [host, guest] = await people(server, "link-host", "link-guest");
  const { callId } = (await create(server, host.cookie)).body;
  await join(host.socket, callId);
  await join(guest.socket, callId);
  const left = next(host.socket, "roompeer");
  assert.equal((await server.auth("logout", { cookie: guest.cookie })).status, 204);
  assert.equal((await left)[0].present, false);
});

test("call links are absent when calls are not local", async t => {
  const server = await testServer(t, { betaCanSignal: async () => true, relayBudget: async () => ({ status: 403, code: "invite_required" }) });
  const [person] = await people(server, "beta-person");
  assert.equal((await server.api("GET", "/videomeet/config")).body.callLinksEnabled, undefined);
  assert.equal((await create(server, person.cookie)).status, 404);
  await assert.rejects(person.socket.timeout(300).emitWithAck("joinroom", { callId: "A".repeat(22) }));
  assert.equal((await fetch(server.origin + "/")).headers.get("referrer-policy"), null);
});
