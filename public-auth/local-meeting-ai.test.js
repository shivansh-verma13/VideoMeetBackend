import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { createVideoMeetServer, readVideoMeetConfig } from "./server.js";
import { isLoopbackAddress } from "./meeting-ai/local-meeting-ai.mjs";
import { localLaunchEnv } from "./release/start-local.js";
import { next, open, reservePort, testServer } from "./server-test-support.js";

const AI = { VIDEOMEET_LOCAL_MEETING_AI: "true" };
const local = {
  ...AI, VIDEOMEET_AUTH_ENABLED: "true", VIDEOMEET_ALLOW_INSECURE_LOOPBACK: "true",
  VIDEOMEET_AUTH_ORIGIN: "http://127.0.0.1:5055", VIDEOMEET_AUTH_DB_PATH: "/fictional/auth.sqlite",
};
const publicMongo = "mongodb+srv://fixture:hidden-password@fictional.mongodb.net/videomeet_public";

test("the local meeting AI flag is accepted only for a loopback SQLite setup", () => {
  assert.equal(readVideoMeetConfig(local).localMeetingAI, true);
  for (const off of [undefined, "", "false"]) {
    assert.equal("localMeetingAI" in readVideoMeetConfig({ ...local, VIDEOMEET_LOCAL_MEETING_AI: off }), false);
  }
  for (const [change, message] of [
    [{ VIDEOMEET_LOCAL_MEETING_AI: "yes" }, /must be true or false/],
    [{ VIDEOMEET_AUTH_ORIGIN: "https://fictional.example.test" }, /must be http:\/\/127\.0\.0\.1/],
    [{ VIDEOMEET_AUTH_ORIGIN: "http://192.168.1.20:5055" }, /valid VideoMeet origin/],
    [{ VIDEOMEET_ALLOW_INSECURE_LOOPBACK: "false" }, /requires HTTPS/],
    [{ VIDEOMEET_AUTH_ENABLED: "false" }, /accounts are not configured/],
    [{ NODE_ENV: "production" }, /NODE_ENV is production/],
    [{ RENDER: "true" }, /RENDER is set/],
    [{ NETLIFY: "true" }, /NETLIFY is set/],
    [{ VIDEOMEET_NETLIFY_PROXY_ENABLED: "true" }, /VIDEOMEET_NETLIFY_PROXY_ENABLED is set/],
    [{ VIDEOMEET_AUTH_DB_PATH: "", VIDEOMEET_AUTH_ORIGIN: "https://fictional.example.test", VIDEOMEET_PUBLIC_MONGODB_URI: publicMongo },
      /VIDEOMEET_PUBLIC_MONGODB_URI is set/],
  ]) {
    assert.throws(() => readVideoMeetConfig({ ...local, ...change }), error => {
      assert.match(error.message, message);
      assert.equal(error.message.includes("hidden-password"), false);
      return true;
    });
  }
});

test("a hand-built config cannot switch local meeting AI on for a hosted server", () => {
  const secure = readVideoMeetConfig({ VIDEOMEET_AUTH_ENABLED: "true", VIDEOMEET_AUTH_ORIGIN: "https://fictional.example.test",
    VIDEOMEET_PUBLIC_MONGODB_URI: publicMongo });
  assert.throws(() => createVideoMeetServer({ ...secure, localMeetingAI: true }, { authStore: {} }), /loopback-only/);
  assert.throws(() => createVideoMeetServer(readVideoMeetConfig(local), { authStore: {} }), /cannot be combined/);
});

test("local meeting AI refuses to listen beyond loopback", async t => {
  for (const address of ["127.0.0.1", "127.8.9.1", "::1", "::ffff:127.0.0.1"]) assert.equal(isLoopbackAddress(address), true);
  for (const address of ["0.0.0.0", "::", "192.168.1.20", "1127.0.0.1", undefined]) assert.equal(isLoopbackAddress(address), false);
  const temp = await mkdtemp(join(tmpdir(), "videomeet-bind-"));
  const port = await reservePort();
  const runtime = createVideoMeetServer(readVideoMeetConfig({ ...local,
    VIDEOMEET_AUTH_ORIGIN: `http://127.0.0.1:${port}`, VIDEOMEET_AUTH_DB_PATH: join(temp, "auth.sqlite") }));
  t.after(async () => { await runtime.close(); await rm(temp, { recursive: true, force: true }); });
  const failed = new Promise(done => runtime.server.once("error", done));
  runtime.server.listen(port, "0.0.0.0");
  assert.match((await failed).message, /Listen on 127\.0\.0\.1/);
  assert.equal(runtime.server.listening, false);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`));
});

test("without the flag no meeting AI route or config exists", async t => {
  const server = await testServer(t);
  const cookie = await server.signup("no-ai");
  assert.equal((await server.api("GET", "/videomeet/config")).body.publicMeetingAI, undefined);
  for (const path of ["/meeting-ai/call", "/meeting-ai/history", "/meeting-ai/recap", "/netlify/meeting-ai/call"]) {
    assert.equal((await server.api("GET", path, { cookie })).status, 404);
  }
});

const enter = async (server, name) => {
  const cookie = await server.signup(name);
  const socket = server.client(cookie, { transports: ["websocket"] });
  await open(socket);
  const post = (path, data, options) => server.api("POST", "/meeting-ai" + path, { cookie, data, ...options });
  const get = path => server.api("GET", "/meeting-ai" + path, { cookie });
  return { cookie, socket, post, get };
};

// Two real sockets in one answered link call. The guest dials; the host owns the lines.
async function inCall(server) {
  const host = await enter(server, "ai-host"), guest = await enter(server, "ai-guest");
  const { callId } = (await server.api("POST", "/videomeet/calls", { cookie: host.cookie })).body;
  for (const p of [host, guest]) assert.equal((await p.socket.timeout(4000).emitWithAck("joinroom", { callId })).ok, true);
  const ringing = next(host.socket, "calluser"), accepted = next(guest.socket, "callaccepted");
  assert.equal((await guest.socket.timeout(4000).emitWithAck("calluser", { callId: "ai-call", room: callId, signalData: { type: "offer" } })).ok, true);
  await ringing;
  host.socket.emit("answercall", { callId: "ai-call", signal: { type: "answer" } });
  await accepted;
  return { host, guest, callId };
}

async function consentAndSay(host, guest, text) {
  const { roomId } = (await host.get("/call")).body;
  for (const p of [host, guest]) {
    assert.equal((await p.post("/call-consent", { roomId, optedIn: true, consentVersion: 0 })).status, 200);
  }
  assert.equal((await host.post("/call-speech", { roomId, operation: "confirm", clientLineId: "line-1", text, consentVersion: 1 })).status, 200);
  return roomId;
}
async function keepAll(people) {
  for (const p of people) {
    const { roomId, transcriptRevision, keepVersion } = (await p.get("/call")).body;
    assert.equal((await p.post("/call-keep", { roomId, approved: true, transcriptRevision, keepVersion })).status, 200);
  }
}
async function savedRecap(person) {
  for (let i = 0; i < 40; i++) {
    const { status, body } = await person.get("/history");
    assert.equal(status, 200);
    if (body.recap) return body.recap;
    await wait(25);
  }
  return null;
}

test("full local flow: consent, confirmed line, keep, hang up, private recaps, approve, remove for both", async t => {
  const server = await testServer(t, { env: { ...AI, VIDEOMEET_LOCAL_ICE: "none" } });
  assert.deepEqual((await server.api("GET", "/videomeet/config")).body, {
    mode: "product", callMode: "local-test", signupEnabled: true, callLinksEnabled: true,
    publicMeetingAI: true, recapDraftsEnabled: true, localMeetingAI: true, localIceServers: [],
  });
  const { host, guest } = await inCall(server);
  const outsider = await enter(server, "ai-outsider");
  const { roomId } = (await host.get("/call")).body;
  assert.equal((await outsider.get("/call")).status, 404);
  const early = { roomId, operation: "confirm", clientLineId: "early", text: "Too soon.", consentVersion: 0 };
  assert.equal((await host.post("/call-consent", { roomId, optedIn: true, consentVersion: 0 })).body.bothOptedIn, false);
  assert.equal((await host.post("/call-speech", { ...early, consentVersion: 1 })).status, 409);
  assert.equal((await guest.post("/call-speech", early)).status, 409);
  assert.equal((await guest.post("/call-consent", { roomId, optedIn: true, consentVersion: 0 })).body.bothOptedIn, true);
  const text = "We will send the signed copy on Friday.";
  assert.equal((await host.post("/call-speech", { roomId, operation: "confirm", clientLineId: "line-1", text, consentVersion: 1 })).status, 200);
  assert.equal((await guest.get("/call")).body.sharedLines[0].text, text);
  const asked = await guest.post("/call-speech", { roomId, operation: "ask", question: "When is the signed copy sent?", consentVersion: 1 });
  assert.equal(asked.body.status, "cited_excerpts");
  await keepAll([host, guest]);
  guest.socket.emit("endcall", { callId: "ai-call", disposition: "hangup" });

  const saved = await savedRecap(host);
  assert.deepEqual(saved.lines.map(line => line.text), [text]);
  assert.equal(saved.canExport, true); // The host owns the lines, although the guest dialled.
  assert.equal((await savedRecap(guest)).canExport, false);
  assert.deepEqual((await outsider.get("/history")).body, { recap: null, recaps: [] });
  assert.equal((await guest.post("/speech/retained-answer", { question: "When is the signed copy sent?" })).body.status, "cited_excerpts");
  assert.equal((await outsider.post("/speech/retained-answer", { question: "When is the signed copy sent?" })).body.status, "no_answer");

  const { epoch } = saved, query = "/recap?roomId=" + roomId + "&epoch=" + epoch;
  assert.equal((await server.api("GET", "/meeting-ai" + query)).status, 401);
  assert.equal((await outsider.get(query)).status, 404);
  assert.equal((await outsider.post("/recap-approve", { roomId, epoch, version: 1 })).status, 404);
  const draft = (await host.get(query)).body;
  assert.equal(draft.state, "draft");
  assert.equal(draft.items[0].text, text);
  assert.equal(draft.items[0].speaker, "you");
  const approve = { roomId, epoch, version: 1 };
  const listed = (await host.get("/recaps")).body.meetings;
  assert.deepEqual(listed.map(m => [m.roomId, m.state]), [[roomId, "draft"]]);
  assert.deepEqual((await outsider.get("/recaps")).body, { meetings: [] });
  assert.equal((await server.api("GET", "/meeting-ai/recaps")).status, 401);
  assert.equal((await host.post("/recap-approve", approve, { from: "https://unrelated.example" })).status, 403);
  assert.equal((await host.post("/recap-approve", approve, { from: null })).status, 403);
  assert.equal((await server.api("POST", "/Meeting-AI/recap-approve", { cookie: host.cookie, data: approve, from: null })).status, 403);
  const items = [{ id: draft.items[0].id, text: "Send the signed copy on Friday.", selected: true }];
  const edited = await host.post("/recap-edit", { roomId, epoch, version: 1, summary: "One promise.", items });
  assert.equal(edited.body.version, 2);
  assert.equal((await host.post("/recap-approve", approve)).status, 409);
  const approved = await host.post("/recap-approve", { ...approve, version: 2 });
  assert.equal(approved.status, 200);
  assert.equal(approved.body.state, "approved");
  const other = (await guest.get(query)).body;
  assert.deepEqual([other.state, other.version, other.items[0].speaker], ["draft", 1, "other"]);

  assert.equal((await outsider.post("/history-revoke", { roomId, epoch })).status, 404);
  assert.equal((await guest.post("/history-revoke", { roomId, epoch })).status, 204);
  for (const p of [host, guest]) assert.equal((await p.get(query)).status, 404);
  assert.deepEqual((await host.get("/history")).body.recaps, []);
});

test("lines are not kept when one person did not approve or the call dropped", async t => {
  for (const drop of [false, true]) {
    await t.test(drop ? "dropped call" : "one approval", async st => {
      const server = await testServer(st, { env: AI });
      const { host, guest } = await inCall(server);
      await consentAndSay(host, guest, "We will send the signed copy on Friday.");
      await keepAll(drop ? [host, guest] : [host]);
      const ended = next(host.socket, "callended");
      if (drop) guest.socket.disconnect();
      else guest.socket.emit("endcall", { callId: "ai-call", disposition: "hangup" });
      await ended;
      await wait(100);
      assert.deepEqual((await host.get("/history")).body, { recap: null, recaps: [] });
    });
  }
});

test("closing the link after both approved keeps the lines", async t => {
  const server = await testServer(t, { env: AI });
  const { host, guest, callId } = await inCall(server);
  await consentAndSay(host, guest, "We will send the signed copy on Friday.");
  await keepAll([host, guest]);
  assert.equal((await server.api("DELETE", "/videomeet/calls/" + callId, { cookie: host.cookie })).status, 204);
  assert.equal((await savedRecap(guest)).lines.length, 1);
});

test("a call by socket ID has no deadline, so it never opens a meeting AI room", async t => {
  const server = await testServer(t, { env: AI });
  const a = await enter(server, "old-caller"), b = await enter(server, "old-callee");
  const ringing = next(b.socket, "calluser"), accepted = next(a.socket, "callaccepted");
  assert.deepEqual(await a.socket.timeout(4000).emitWithAck("calluser",
    { callId: "old-call", userToCall: b.socket.id, signalData: { type: "offer" }, name: "x" }), { ok: true });
  await ringing;
  b.socket.emit("answercall", { callId: "old-call", signal: { type: "answer" } });
  await accepted;
  assert.equal((await a.get("/call")).status, 404);
});

test("the local launcher sets safe defaults and refuses hosted or non-loopback settings", async t => {
  const env = localLaunchEnv({});
  assert.equal(env.VIDEOMEET_AUTH_ORIGIN, "http://127.0.0.1:5055");
  assert.equal(env.VIDEOMEET_LOCAL_MEETING_AI, "true");
  assert.equal(readVideoMeetConfig(env).localMeetingAI, true);
  assert.equal(localLaunchEnv({ PORT: "6001", VIDEOMEET_AUTH_ORIGIN: "http://localhost:6001" }).VIDEOMEET_AUTH_ORIGIN, "http://localhost:6001");
  assert.equal("VIDEOMEET_BETA_METERED_KEY" in localLaunchEnv({ VIDEOMEET_BETA_METERED_KEY: "fictional" }), false);
  for (const bad of [
    { NODE_ENV: "production" }, { RENDER: "true" }, { VIDEOMEET_PUBLIC_MONGODB_URI: publicMongo },
    { VIDEOMEET_AUTH_ORIGIN: "http://192.168.1.20:5055" }, { VIDEOMEET_AUTH_ORIGIN: "https://127.0.0.1:5055" },
    { VIDEOMEET_AUTH_ORIGIN: "http://127.0.0.1:9999" }, { PORT: "0" }, { PORT: "70000" }, { VIDEOMEET_LOCAL_ICE: "x" },
  ]) assert.throws(() => localLaunchEnv(bad));
  const temp = await mkdtemp(join(tmpdir(), "videomeet-ui-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  assert.throws(() => localLaunchEnv({ VIDEOMEET_UI_DIR: temp }), /no index\.html/);
  await writeFile(join(temp, "index.html"), "fictional UI");
  assert.equal(localLaunchEnv({ VIDEOMEET_UI_DIR: temp }).VIDEOMEET_UI_DIR, resolve(temp));
  const run = args => new Promise(done => execFile(process.execPath, [resolve(import.meta.dirname, "release/start-local.js"), ...args],
    (error, stdout, stderr) => done({ code: error?.code ?? 0, stdout, stderr })));
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  for (const name of Object.keys(env).filter(k => !/ENABLED|INSECURE/.test(k))) assert.ok(help.stdout.includes(name), name);
  assert.equal((await run(["--port"])).code, 2);
});
