import test from "node:test";
import assert from "node:assert/strict";
import { registerCallSignaling } from "./signaling.js";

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
