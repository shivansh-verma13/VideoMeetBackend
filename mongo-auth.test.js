import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { fork } from "node:child_process";
import { io } from "socket.io-client";
import { readVideoMeetConfig } from "./server.js";

test("Atlas settings are opt-in, staging only, and mutually exclusive with SQLite", () => {
  const env = {
    VIDEOMEET_AUTH_ENABLED: "true",
    VIDEOMEET_AUTH_ORIGIN: "https://videomeet-private-call-test.onrender.com",
    VIDEOMEET_STAGING_MONGODB_URI: "mongodb+srv://fictional.mongodb.net/",
  };
  assert.ok(readVideoMeetConfig(env).auth.mongoUri);
  assert.throws(() => readVideoMeetConfig({ ...env, VIDEOMEET_AUTH_DB_PATH: "/tmp/db" }));
  assert.throws(() => readVideoMeetConfig({ ...env, VIDEOMEET_AUTH_ORIGIN: "https://other.onrender.com" }));
  assert.throws(() => readVideoMeetConfig({ ...env, VIDEOMEET_AUTH_USERNAME: "fixture" }));
});

const uri = process.env.VIDEOMEET_TEST_MONGODB_URI;

test("isolated Mongo fixture: account, session, and revocation survive process restarts", { skip: !uri, timeout: 35000 }, async t => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=vmfixture$/);
  let proc;
  async function stop() {
    if (!proc || proc.exitCode !== null) return;
    const exit = once(proc, "exit");
    proc.send("close");
    assert.deepEqual(await exit, [0, null]);
  }
  t.after(stop);
  async function start(advanceMs = 0) {
    proc = fork(new URL("./test-fixtures/mongo-auth-worker.js", import.meta.url), [], { env: { VIDEOMEET_TEST_MONGODB_URI: uri, VIDEOMEET_FIXTURE_CLOCK_OFFSET: String(advanceMs) } });
    const origin = await Promise.race([
      once(proc, "message").then(([origin]) => origin),
      once(proc, "exit").then(([code]) => { throw Error("Fixture boot failed: " + code); }),
    ]);
    return { origin, auth: (path, data, cookie) => fetch(origin + "/auth/" + path, {
      method: data === undefined ? "GET" : "POST",
      headers: { origin, "content-type": "application/json", ...(cookie && { cookie }) },
      body: data === undefined ? undefined : JSON.stringify(data),
    }) };
  }
  let service = await start();
  const account = { username: "fictional-" + Date.now(), password: "Never a real passphrase 23!" };
  const signedUp = await service.auth("signup", account);
  assert.equal(signedUp.status, 201);
  const cookie = signedUp.headers.get("set-cookie").split(";")[0];
  assert.equal((await service.auth("signup", { ...account, username: account.username.toUpperCase() })).status, 409);

  await stop();
  service = await start();
  assert.equal((await (await service.auth("session", undefined, cookie)).json()).user.username, account.username);
  const socket = io(service.origin, { extraHeaders: { cookie, origin: service.origin }, transports: ["websocket"], reconnection: false });
  t.after(() => socket.close());
  await once(socket, "connect");
  const created = await service.auth("recovery-codes", { password: account.password }, cookie);
  assert.equal(created.status, 201);
  const { codes } = await created.json();
  const newPassword = "Different fictional passphrase 34!";
  const disconnected = once(socket, "disconnect");
  const recovery = { username: account.username, code: codes[0], newPassword };
  const resets = await Promise.all([service.auth("recover", recovery), service.auth("recover", recovery)]);
  assert.deepEqual(resets.map(r => r.status).sort(), [204, 401]);
  assert.equal((await disconnected)[0], "io server disconnect");
  await stop();

  service = await start();
  assert.deepEqual(await (await service.auth("session", undefined, cookie)).json(), { authenticated: false });
  // The five requests in this fixture already consumed its persisted budget.
  assert.equal((await service.auth("login", account)).status, 429);
  await stop();
  service = await start(61000);
  assert.equal((await service.auth("login", account)).status, 401);
  const loggedIn = await service.auth("login", { ...account, password: newPassword });
  assert.equal(loggedIn.status, 200);
  const latestCookie = loggedIn.headers.get("set-cookie").split(";")[0];
  assert.equal((await service.auth("logout", {}, latestCookie)).status, 204);
  await stop();

  service = await start();
  assert.deepEqual(await (await service.auth("session", undefined, latestCookie)).json(), { authenticated: false });
});
