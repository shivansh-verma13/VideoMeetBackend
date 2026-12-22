import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { io as connect } from "socket.io-client";
import { createVideoMeetServer, readVideoMeetConfig } from "./server.js";

export async function reservePort() {
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const { port } = reserve.address();
  await new Promise(resolve => reserve.close(resolve));
  return port;
}

// A real server on a free loopback port. `env` adds launch settings.
export async function testServer(t, { env = {}, ...options } = {}) {
  const temp = await mkdtemp(join(tmpdir(), "videomeet-test-"));
  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const ui = join(temp, "ui");
  await mkdir(ui);
  await writeFile(join(ui, "index.html"), "fictional Screening Room UI");
  const config = readVideoMeetConfig({
    VIDEOMEET_AUTH_ENABLED: "true", VIDEOMEET_ALLOW_INSECURE_LOOPBACK: "true",
    VIDEOMEET_AUTH_ORIGIN: origin, VIDEOMEET_AUTH_DB_PATH: join(temp, "fixture.sqlite"),
    VIDEOMEET_UI_DIR: ui, ...env,
  });
  let time = Date.now();
  const runtime = createVideoMeetServer(config, { now: () => time, sessionSweepMs: 25, ...options });
  runtime.server.listen(port, "127.0.0.1");
  await once(runtime.server, "listening");
  const clients = [];
  t.after(async () => {
    for (const socket of clients) socket.disconnect();
    await runtime.close();
    await rm(temp, { recursive: true, force: true });
  });
  const auth = (path, { cookie, data, origin: from = origin, method = "POST" } = {}) =>
    fetch(origin + "/auth/" + path, {
      method,
      headers: { Origin: from, ...(cookie && { Cookie: cookie }), ...(data && { "Content-Type": "application/json" }) },
      body: data && JSON.stringify(data),
    });
  // `from: null` sends no Origin header.
  const api = async (method, path, { cookie, data, from = origin, headers } = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers: { ...(from && { Origin: from }), ...(cookie && { Cookie: cookie }),
        ...(data !== undefined && { "Content-Type": "application/json" }), ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };
  const signup = async (username) => {
    const response = await auth("signup", { data: { username, password: "fictional passphrase never used elsewhere" } });
    assert.equal(response.status, 201);
    const setCookie = response.headers.get("set-cookie");
    assert.equal(/(?:^|; )Path=\/(?:;|$)/.test(setCookie), true);
    assert.equal(/; HttpOnly(?:;|$)/.test(setCookie), true);
    assert.equal(/; SameSite=Strict(?:;|$)/.test(setCookie), true);
    assert.equal((await response.json()).user.username, username);
    return setCookie.split(";")[0];
  };
  const client = (cookie, { transports = ["polling", "websocket"], from = origin } = {}) => {
    const socket = connect(origin, {
      autoConnect: false, reconnection: false, forceNew: true, transports,
      extraHeaders: { Origin: from, ...(cookie && { Cookie: cookie }) },
    });
    clients.push(socket);
    return socket;
  };
  return {
    origin, auth, signup, client, api, runtime,
    advance: ms => { time += ms; },
    expire: () => { time += 9 * 60 * 60 * 1000; },
  };
}

export function next(socket, event) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.off(event, handler); reject(Error("Timed out awaiting " + event)); }, 5000);
    const handler = (...args) => { clearTimeout(timeout); resolve(args); };
    socket.once(event, handler);
  });
}
export async function open(socket) {
  const connected = next(socket, "connect");
  socket.connect();
  await connected;
}
export async function offered(caller, callee, callId) {
  const ringing = next(callee, "calluser");
  const ack = await caller.timeout(4000).emitWithAck("calluser", {
    callId, userToCall: callee.id, signalData: { type: "offer" }, name: "Fictional tester",
  });
  assert.deepEqual(ack, { ok: true });
  assert.equal((await ringing)[0].from, caller.id);
  const accepted = next(caller, "callaccepted");
  callee.emit("answercall", { callId, signal: { type: "answer" } });
  assert.equal((await accepted)[0].callId, callId);
}
