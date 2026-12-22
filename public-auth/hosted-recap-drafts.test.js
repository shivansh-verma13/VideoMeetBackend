import assert from "node:assert/strict";
import { createHmac, randomUUID, scryptSync } from "node:crypto";
import { request } from "node:http";
import test from "node:test";
import { openAuthStore } from "./auth-store.js";
import { featureAllows, readFeatureSwitches } from "./feature-switches.js";
import { createMemoryCollection } from "./meeting-ai/memory-collection.mjs";
import { createPublicReviewedHistory } from "./meeting-ai/public-reviewed-history.mjs";
import { createRecapDrafts } from "./meeting-ai/recap-drafts.mjs";
import { createVideoMeetServer, readVideoMeetConfig } from "./server.js";

const direct = "https://render-account.example.test";
const browser = "https://videomeeet.netlify.app";
const secret = "fictional-test-proxy-secret-never-deploy";
const siteId = "a8384fe9-4bf2-4424-aa5d-4054b56cf124";
const signedSite = "https://fixture-video.netlify.app";
const password = "fictional-test-password-never-deploy";
const tenantId = "public-videomeet";
const env = {
  VIDEOMEET_AUTH_ENABLED: "true",
  VIDEOMEET_AUTH_ORIGIN: direct,
  VIDEOMEET_PUBLIC_MONGODB_URI: "mongodb+srv://fixture:fixture@isolated.mongodb.net/videomeet_public",
  VIDEOMEET_NETLIFY_PROXY_ENABLED: "true",
  VIDEOMEET_NETLIFY_BROWSER_ORIGIN: browser,
  VIDEOMEET_NETLIFY_SIGNED_SITE_URL: signedSite,
  VIDEOMEET_NETLIFY_UPSTREAM_ORIGIN: direct,
  VIDEOMEET_NETLIFY_SITE_ID: siteId,
  VIDEOMEET_NETLIFY_PROXY_SECRET: secret,
};

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const epoch = 1765840000000;
const message = encode({ alg: "HS256" }) + "." + encode({ iss: "netlify", exp: epoch / 1000 + 600,
  deploy_context: "production", netlify_id: siteId, site_url: signedSite });
const signed = { Origin: browser, "Sec-Fetch-Site": "same-origin",
  "x-nf-sign": message + "." + createHmac("sha256", secret).update(message).digest("base64url") };

// Two people who kept lines from one call, plus an outsider, in a stand-in for the shared database.
async function world() {
  const store = openAuthStore();
  const salt = Buffer.alloc(16, 6);
  const users = {};
  for (const name of ["fixture-owner", "fixture-guest", "fixture-outsider"]) {
    users[name.slice(8)] = await store.signup(name, name, salt, scryptSync(password, salt, 64));
  }
  const history = createPublicReviewedHistory({ enabled: true, collection: createMemoryCollection({ now: () => epoch }), now: () => epoch });
  const drafts = createMemoryCollection({ now: () => epoch });
  const participantIds = [users.owner.id, users.guest.id];
  const call = { roomId: randomUUID(), epoch: randomUUID() };
  assert.ok(await history.persistClosed({ tenantId, ...call, participantIds, ownerId: users.owner.id,
    closedAt: epoch - 1000, revision: 1, approvals: participantIds.map(accountId => ({ accountId, epoch: call.epoch, revision: 1 })),
    segments: [{ segmentId: randomUUID(), speakerId: users.owner.id, text: "We decided to print on Friday." }] }));
  return { store, users, history, drafts, call };
}

async function serve(t, w, switches = {}, { rehearsalIds, prep } = {}) {
  const config = readVideoMeetConfig({ ...env, ...switches });
  const recaps = createRecapDrafts({ history: w.history, collection: w.drafts, now: () => epoch });
  const runtime = createVideoMeetServer(config, {
    authStore: w.store, now: () => epoch, publicMeetingPrep: prep,
    netlifyCallPilot: { ticketStore: { replace() {}, take() {} }, canSignal: () => true, isAvailable: () => true },
    publicMeetingLive: { enabled: true, history: w.history, recaps, rehearsalIds },
  });
  await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
  // Closing the server also closes the account store, so restarts reuse it through `keepStore`.
  const stop = () => runtime.close();
  t.after(() => (runtime.server.listening ? stop() : undefined));
  const api = (path, { method = "GET", headers = signed, cookie, body } = {}) => new Promise((resolve, reject) => {
    const payload = body && JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port: runtime.server.address().port, path: "/netlify" + path, method,
      headers: { Host: new URL(direct).host, ...headers, ...(cookie && { Cookie: cookie }),
        ...(body && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }) } }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => text += chunk);
      res.on("end", () => {
        let data;
        try { data = JSON.parse(text); } catch { data = text; }
        resolve({ status: res.statusCode, body: data, headers: res.headers });
      });
    });
    req.on("error", reject);
    req.end(payload || undefined);
  });
  const login = async name => {
    const response = await api("/auth/login", { method: "POST", body: { username: "fixture-" + name, password } });
    assert.equal(response.status, 200);
    return response.headers["set-cookie"][0].split(";")[0];
  };
  return { api, login, stop };
}

const read = call => "/meeting-ai/recap?" + new URLSearchParams(call);
const routes = call => [["/meeting-ai/recaps"], [read(call)],
  ["/meeting-ai/recap-edit", { method: "POST", body: { ...call, version: 1, summary: "x", items: [] } }],
  ["/meeting-ai/recap-approve", { method: "POST", body: { ...call, version: 1 } }]];

test("feature switches default to off, and a bad value warns without stopping anything", () => {
  const warnings = [];
  const warn = text => warnings.push(text);
  const id = randomUUID();
  assert.deepEqual(readFeatureSwitches({}, warn), { recapDrafts: "off", callLinks: "off", testerIds: new Set() });
  assert.deepEqual(warnings, []);
  const bad = readFeatureSwitches({ VIDEOMEET_PUBLIC_RECAP_DRAFTS: "yes-secret", VIDEOMEET_PUBLIC_CALL_LINKS: "ON",
    VIDEOMEET_FEATURE_TESTER_IDS: id + ",nope" }, warn);
  assert.equal(bad.recapDrafts, "off");
  assert.equal(bad.callLinks, "off");
  assert.equal(bad.testerIds.size, 0);
  assert.equal(warnings.length, 3);
  assert.doesNotMatch(warnings.join(" "), /yes-secret|nope/);
  const testers = readFeatureSwitches({ VIDEOMEET_PUBLIC_RECAP_DRAFTS: "testers", VIDEOMEET_FEATURE_TESTER_IDS: " " + id + " " }, warn);
  assert.equal(featureAllows(testers, "recapDrafts", id), true);
  assert.equal(featureAllows(testers, "recapDrafts", randomUUID()), false);
  assert.equal(featureAllows(testers, "callLinks", id), false);
  assert.equal(featureAllows(readFeatureSwitches({ VIDEOMEET_PUBLIC_RECAP_DRAFTS: "on" }, warn), "recapDrafts", randomUUID()), true);
  assert.equal(readVideoMeetConfig({ ...env, VIDEOMEET_PUBLIC_RECAP_DRAFTS: "" }).features, undefined);
});

test("with the switch off or invalid, no recap route exists and nothing is advertised", async t => {
  for (const switches of [{}, { VIDEOMEET_PUBLIC_RECAP_DRAFTS: "maybe" }]) {
    const w = await world();
    const { api, login } = await serve(t, w, switches);
    const cookie = await login("owner");
    for (const [path, options] of routes(w.call)) assert.equal((await api(path, { ...options, cookie })).status, 404);
    const config = await api("/videomeet/config", { cookie });
    assert.equal(config.body.publicMeetingAI, true);
    assert.equal("recapDraftsEnabled" in config.body, false);
    assert.equal(await w.drafts.countDocuments({}), 0);
  }
});

test("signed hosted recap: private drafts, edit, approve, and every refusal", async t => {
  const w = await world();
  const { api, login } = await serve(t, w, { VIDEOMEET_PUBLIC_RECAP_DRAFTS: "on" });
  assert.equal((await api("/videomeet/config")).body.recapDraftsEnabled, true);
  const owner = await login("owner"), guest = await login("guest"), outsider = await login("outsider");

  assert.equal((await api("/meeting-ai/recaps", { cookie: owner })).body.meetings.length, 1);
  const draft = await api(read(w.call), { cookie: owner });
  assert.equal(draft.status, 200);
  assert.equal(draft.headers["cache-control"], "no-store");
  assert.equal(draft.body.state, "draft");

  for (const [path, options] of routes(w.call)) {
    assert.equal((await api(path, { ...options, cookie: owner, headers: { ...signed, "x-nf-sign": "" } })).status, 403);
    assert.equal((await api(path, options)).status, 401);
  }
  const post = { method: "POST", body: { ...w.call, version: 1 }, cookie: owner };
  assert.equal((await api("/meeting-ai/recap-approve", { ...post, headers: { "x-nf-sign": signed["x-nf-sign"] } })).status, 403);
  assert.equal((await api(read(w.call), { cookie: outsider })).status, 404);
  assert.equal((await api("/meeting-ai/recap-approve", { ...post, cookie: outsider })).status, 404);

  const items = draft.body.items.map(({ id, selected }) => ({ id, selected, text: "Print on Friday." }));
  const edit = { method: "POST", cookie: owner, body: { ...w.call, version: 1, summary: "Mine.", items } };
  assert.equal((await api("/meeting-ai/recap-edit", edit)).body.version, 2);
  assert.equal((await api("/meeting-ai/recap-edit", edit)).status, 409);
  assert.equal((await api(read(w.call), { cookie: guest })).body.version, 1);
  const approved = await api("/meeting-ai/recap-approve", { ...post, body: { ...w.call, version: 2 } });
  assert.equal(approved.body.state, "approved");

  let limited;
  for (let i = 0; i < 61; i++) limited = await api("/meeting-ai/recap-approve", { ...post, body: { ...w.call, version: 3 } });
  assert.equal(limited.status, 429);
  assert.equal((await api(read(w.call), { cookie: owner })).status, 200);
  assert.equal((await api("/meeting-ai/recap-approve", { ...post, cookie: guest })).status, 200);

  // Remove for both, through the existing signed route: nothing is readable afterwards.
  const removed = await api("/meeting-ai/history-revoke", { method: "POST", cookie: guest, body: w.call });
  assert.equal(removed.status, 204);
  assert.equal((await api(read(w.call), { cookie: owner })).status, 404);
  assert.equal(await w.drafts.countDocuments({}), 0);
});

test("testers mode serves and advertises drafts to listed accounts only", async t => {
  const w = await world();
  const { api, login } = await serve(t, w, { VIDEOMEET_PUBLIC_RECAP_DRAFTS: "testers", VIDEOMEET_FEATURE_TESTER_IDS: w.users.owner.id });
  const owner = await login("owner"), guest = await login("guest");
  assert.equal((await api("/videomeet/config", { cookie: owner })).body.recapDraftsEnabled, true);
  for (const cookie of [guest, undefined]) assert.equal("recapDraftsEnabled" in (await api("/videomeet/config", { cookie })).body, false);
  assert.equal((await api(read(w.call), { cookie: owner })).status, 200);
  for (const [path, options] of routes(w.call)) assert.equal((await api(path, { ...options, cookie: guest })).status, 404);
  assert.equal(await w.drafts.countDocuments({}), 1);
});

test("a saved draft is still there after the server restarts", async t => {
  const w = await world();
  const keepStore = w.store.close?.bind(w.store);
  w.store.close = () => {};
  t.after(() => keepStore?.());
  const on = { VIDEOMEET_PUBLIC_RECAP_DRAFTS: "on" };
  const first = await serve(t, w, on);
  const cookie = await first.login("owner");
  await first.api(read(w.call), { cookie });
  assert.equal((await first.api("/meeting-ai/recap-approve", { method: "POST", cookie, body: { ...w.call, version: 1 } })).status, 200);
  await first.stop();
  const second = await serve(t, w, on);
  assert.equal((await second.api(read(w.call), { cookie })).body.state, "approved");
});

test("a rehearsal keeps the trusted origin, so asking about a saved meeting still works", async t => {
  const w = await world();
  const { api, login } = await serve(t, w, {}, {
    rehearsalIds: new Set([w.users.owner.id, w.users.guest.id]),
    prep: { enabled: true, tenantId, ledger: w.history, available: () => true },
  });
  const cookie = await login("owner");
  const answer = await api("/meeting-ai/speech/retained-answer", { method: "POST", cookie, body: { question: "When do we print?" } });
  assert.equal(answer.status, 200);
});

test("a draft whose insert is refused is never returned or stored", async () => {
  const w = await world();
  const recaps = createRecapDrafts({ history: w.history, collection: w.drafts, now: () => epoch, insertDraft: async () => null });
  assert.equal(await recaps.get({ tenantId, accountId: w.users.owner.id }, w.call), null);
  assert.equal(await w.drafts.countDocuments({}), 0);
});
