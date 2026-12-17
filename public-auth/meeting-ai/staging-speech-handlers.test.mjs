import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { createVerifiedCallConsent } from "./verified-call-consent.mjs";
import { createConsentLedger } from "./consent-ledger.mjs";
import { createStagingSpeechHandlers } from "./staging-speech-handlers.mjs";

test("private staging HTTP binds fictional speech to session, origin, current call and consent", async t => {
  assert.equal(createStagingSpeechHandlers({ enabled: true }), null);
  let doc;
  const ledger = createConsentLedger({
    findOne: async ({ _id }) => doc?._id === _id ? structuredClone(doc) : null,
    insertOne: async next => { doc = structuredClone(next); },
    replaceOne: async ({ _id, version }, next) => {
      if (doc?._id !== _id || doc?.version !== version) return { modifiedCount: 0 };
      doc = structuredClone(next);
      return { modifiedCount: 1 };
    },
  });
  const tenantId = "fictional-scope";
  const roster = ["alice", "bob"];
  const signaling = createVerifiedCallConsent({
    ledger, findVerifiedScope: async accountIds => ({ tenantId, accountIds, fictional: true }),
  });
  const callRef = {};
  const { roomId } = await signaling.answered(callRef, ...roster.map(userId => ({ connected: true, data: { userId } })));
  const { epoch } = signaling.resolveCurrentFictional({ accountId: "alice", roomId });
  let origin;
  const app = express();
  const sessions = new Map([["vm=local-fixture-alice", "alice"], ["vm=local-fixture-outsider", "eve"]]);
  const routes = createStagingSpeechHandlers({
    enabled: true, fictionalOnly: true, ledger,
    sameOrigin: (req, strict) => strict === true && req.get("Origin") === origin,
    sessionUser: req => ({ id: sessions.get(req.get("Cookie")) }),
    resolveCurrent: signaling.resolveCurrentFictional,
  });
  app.post("/append", express.json({ limit: "8kb" }), routes.append);
  app.post("/read", express.json({ limit: "8kb" }), routes.read);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, "listening");
  origin = `http://127.0.0.1:${server.address().port}`;
  const call = (path, body, headers = {}) => fetch(origin + path, { method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", "Origin": origin, "Cookie": "vm=local-fixture-alice", ...headers } });
  const scope = { roomId, epoch };
  const sample = { ...scope, streamId: "audio-fixture", ordinal: 0, text: "The fictional launch is Thursday." };
  assert.equal((await call("/append", sample, { Origin: "https://unrelated.invalid" })).status, 403);
  assert.equal((await call("/append", sample, { Cookie: "" })).status, 401);
  assert.equal((await call("/append", sample, { Cookie: "vm=local-fixture-outsider" })).status, 404);
  assert.equal((await call("/append", { ...sample, tenantId: "override" })).status, 400);
  assert.equal((await call("/append", sample)).status, 404);
  for (const accountId of roster) await ledger.setConsent({ tenantId, accountId }, { ...scope, granted: true });
  const wrote = await call("/append", sample);
  assert.equal(wrote.status, 200);
  assert.equal(wrote.headers.get("cache-control"), "no-store");
  const { revision, segmentId } = await wrote.json();
  assert.deepEqual(await (await call("/read", { ...scope, revision })).json(),
    { revision, segments: [{ segmentId, text: sample.text }] });
  await ledger.setConsent({ tenantId, accountId: "bob" }, { ...scope, granted: false });
  assert.equal((await call("/read", { ...scope, revision })).status, 404);
  assert.equal((await call("/append", { ...sample, ordinal: 1 })).status, 404);
  await signaling.ended(callRef);
  assert.equal(signaling.resolveCurrentFictional({ accountId: "alice", roomId }), null);
});
