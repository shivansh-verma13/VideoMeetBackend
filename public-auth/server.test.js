import assert from "node:assert/strict";
import test from "node:test";
import { readVideoMeetConfig } from "./server.js";
import { next, offered, open, testServer } from "./server-test-support.js";

test("product configuration fails closed without storage or explicit local opt-in", () => {
  const env = { VIDEOMEET_AUTH_ENABLED: "true", VIDEOMEET_AUTH_ORIGIN: "http://localhost:8123" };
  assert.throws(() => readVideoMeetConfig(env), /persistent auth database/);
  assert.throws(() => readVideoMeetConfig({ ...env, VIDEOMEET_AUTH_DB_PATH: "/fictional" }), /requires HTTPS/);
  assert.equal(readVideoMeetConfig({}).auth, null);
});

test("same-origin product entry, valid account sessions, both call directions, and logout cleanup", async t => {
  const { origin, auth, signup, client } = await testServer(t);
  assert.equal(await (await fetch(origin + "/")).text(), "fictional Screening Room UI");
  const boot = await fetch(origin + "/videomeet/config");
  assert.deepEqual(await boot.json(), { mode: "product", callMode: "local-test", callLinksEnabled: true, signupEnabled: true });
  assert.equal(boot.headers.get("cache-control"), "no-store");
  const first = await signup("fictional-first"), second = await signup("fictional-second");
  const a = client(first, { transports: ["polling"] });
  const b = client(second, { transports: ["websocket"] });
  await Promise.all([open(a), open(b)]);
  await offered(a, b, "first-call");
  const ended = next(b, "callended");
  a.emit("endcall", { callId: "first-call" });
  assert.equal((await ended)[0].callId, "first-call");
  await offered(b, a, "reverse-call");
  const disconnected = next(a, "disconnect");
  const survivor = next(b, "callended");
  assert.equal((await auth("logout", { cookie: first })).status, 204);
  assert.equal((await disconnected)[0], "io server disconnect");
  assert.equal((await survivor)[0].callId, "reverse-call");
  assert.equal(b.connected, true);
});

test("admission denies absent sessions and only permits the configured origin", async t => {
  const { signup, client } = await testServer(t);
  const cookie = await signup("fictional-boundary");
  for (const socket of [
    client(null, { transports: ["polling"] }),
    client(null, { transports: ["websocket"] }),
    client(cookie, { from: "https://unrelated.example", transports: ["websocket"] }),
  ]) {
    const refused = next(socket, "connect_error");
    socket.connect();
    await refused;
    assert.equal(socket.connected, false);
  }
});

test("idle socket is disconnected when its authenticated session expires", async t => {
  const { signup, client, expire } = await testServer(t);
  const a = client(await signup("fictional-expiry"), { transports: ["websocket"] });
  await open(a);
  const ended = next(a, "disconnect");
  expire();
  assert.equal((await ended)[0], "io server disconnect");
});

test("signed-in browser transport can upgrade from polling to WebSocket", async t => {
  const { signup, client } = await testServer(t);
  const socket = client(await signup("fictional-upgrade"));
  const ready = next(socket, "connect");
  socket.connect();
  const upgraded = next(socket.io.engine, "upgrade");
  await ready;
  assert.equal((await upgraded)[0].name, "websocket");
});

test("a relay adapter without an invite admission guard remains disabled", async t => {
  let providerCalled = false;
  const {origin, signup, client} = await testServer(t, {
    relayBudget: async () => { providerCalled = true; throw new Error("must fail closed"); },
  });
  assert.deepEqual(await (await fetch(origin + "/videomeet/config")).json(), {mode: "product", callMode: "off", signupEnabled: true});
  const cookie = await signup("fictional-no-beta");
  const refused = client(cookie, {transports:["websocket"]});
  const denied = next(refused, "connect_error");
  refused.connect();
  await denied;
  const blocked = await fetch(origin + "/videomeet/relay", {
    method: "POST", headers: { Origin: origin, Cookie: cookie },
  });
  assert.equal(blocked.status, 404);
  assert.equal(providerCalled, false);
});

test("disabling the beta relay route leaves signed-in entry working", async t => {
  const {origin, signup, auth} = await testServer(t);
  const cookie = await signup("rollback-fixture");
  const response = await fetch(origin + "/videomeet/relay", {
    method: "POST", headers: {Origin: origin, Cookie:cookie},
  });
  assert.equal(response.status, 404);
  const session = await auth("session",{cookie,method:"GET"});
  assert.equal((await session.json()).user.username, "rollback-fixture");
});

test("invite beta config discloses mode, not credentials, and gates signaling", async t => {
  const {origin,signup,auth,client}=await testServer(t,{
    betaCanSignal: async id => id === allowedID,
    relayBudget: async user => user?.id === allowedID
      ? {status:200,config:{iceTransportPolicy:"relay",iceServers:[]},expiresAt:123456,readyAt:120}
      : {status:403,code:"invite_required"},
  });
  let allowedID;
  assert.deepEqual(await (await fetch(origin+"/videomeet/config")).json(),{mode:"product",relayMode:"invite-beta",callMode:"invite-beta",signupEnabled:true});
  const allowed=await signup("beta-allowed");
  allowedID=(await (await auth("session",{cookie:allowed,method:"GET"})).json()).user.id;
  assert.ok(allowedID);
  const stranger=client(await signup("beta-uninvited"),{transports:["websocket"]});
  const denied=next(stranger,"connect_error");
  stranger.connect();
  await denied;
  await open(client(allowed));
  const relay = (cookie, from = origin) => fetch(origin + "/videomeet/relay", {
    method: "POST", headers: { Origin: from, ...(cookie ? { Cookie: cookie } : {}) },
  });
  assert.equal((await relay()).status, 403);
  assert.equal((await relay(allowed,"http://fictional.invalid")).status, 403);
  const out = await relay(allowed);
  assert.equal(out.headers.get("cache-control"), "no-store");
  assert.equal((await out.json()).readyAt, 120);
  await auth("logout", {cookie: allowed});
  assert.equal((await relay(allowed)).status, 403);
});
