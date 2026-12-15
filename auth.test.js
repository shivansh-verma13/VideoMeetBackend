import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { authConfig, createAuthRouter } from "./auth.js";

const origin = "http://127.0.0.1:3000";
const username = "fictional-host";
const password = "fixture-only-password-not-a-secret";
const salt = Buffer.alloc(16, 42);
const fixtureEnv = {
  VIDEOMEET_AUTH_ENABLED: "true",
  VIDEOMEET_AUTH_ORIGIN: origin,
  VIDEOMEET_AUTH_USERNAME: username,
  VIDEOMEET_AUTH_SCRYPT: salt.toString("hex") + ":" + scryptSync(password, salt, 64).toString("hex"),
};

async function useApi(t, options = {}, config = authConfig(fixtureEnv)) {
  const app = express();
  const auth = createAuthRouter(config, options);
  app.use("/auth", auth);
  const http = createServer(app);
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await new Promise((resolve, reject) => http.close((error) => error ? reject(error) : resolve()));
    auth.close();
  };
  t.after(stop);
  const base = "http://127.0.0.1:" + http.address().port;
  const request = (endpoint, { method = "GET", body, cookie, askOrigin = origin } = {}) => {
    const headers = {};
    if (askOrigin) headers.Origin = askOrigin;
    if (cookie) headers.Cookie = cookie;
    if (body) headers["Content-Type"] = "application/json";
    return fetch(base + "/auth/" + endpoint, { method, headers, body: body ? JSON.stringify(body) : undefined });
  };
  request.stop = stop;
  return request;
}

const post = { method: "POST", body: { username, password } };

test("opt-in config requires exact safe origin and credential hash", () => {
  assert.equal(authConfig({}), null);
  assert.equal(authConfig({ ...fixtureEnv, VIDEOMEET_AUTH_ORIGIN: origin + "/" }), null);
  assert.equal(authConfig({ ...fixtureEnv, VIDEOMEET_AUTH_ORIGIN: "http://example.test" }), null);
  assert.equal(authConfig({ ...fixtureEnv, VIDEOMEET_AUTH_SCRYPT: "not-a-hash" }), null);
  assert.equal(authConfig({ ...fixtureEnv, VIDEOMEET_AUTH_ORIGIN: "https://fictional.example" }).secure, true);
});

test("unsupported auth config stays disabled", async (t) => {
  const request = await useApi(t, {}, null);
  assert.equal((await request("session")).status, 503);
});

test("fictional login, session hydration, rotation, and logout", async (t) => {
  const request = await useApi(t);
  const empty = await request("session");
  assert.deepEqual(await empty.json(), { authenticated: false });
  const login = await request("login", post);
  assert.equal(login.status, 200);
  assert.equal(login.headers.get("access-control-allow-origin"), origin);
  assert.equal(login.headers.get("access-control-allow-credentials"), "true");
  assert.equal(login.headers.get("cache-control"), "no-store");
  assert.deepEqual(await login.json(), { authenticated: true, user: { id: "local:" + username, username } });
  const setCookie = login.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /(?:^|; )Path=\/(?:;|$)/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(";")[0];
  assert.equal((await (await request("session", { cookie })).json()).authenticated, true);
  const renewed = await request("login", { ...post, cookie });
  assert.equal(renewed.status, 200);
  const nextCookie = renewed.headers.get("set-cookie").split(";")[0];
  assert.notEqual(nextCookie, cookie);
  assert.equal((await (await request("session", { cookie })).json()).authenticated, false);
  assert.equal((await request("logout", { method: "POST", cookie: nextCookie })).status, 204);
  assert.equal((await (await request("session", { cookie: nextCookie })).json()).authenticated, false);
});

test("wrong origins, absent mutation origin, and abusive attempts fail", async (t) => {
  const request = await useApi(t, { maxAttempts: 2 });
  assert.equal((await request("login", { ...post, askOrigin: "https://unrelated.example" })).status, 403);
  assert.equal((await request("login", { ...post, askOrigin: null })).status, 403);
  const wrong = { ...post, body: { username, password: "fictional-wrong" } };
  assert.equal((await request("login", wrong)).status, 401);
  assert.equal((await request("login", wrong)).status, 401);
  assert.equal((await request("login", post)).status, 429);
});

test("expired sessions fail even with a retained browser cookie", async (t) => {
  let time = Date.now();
  const request = await useApi(t, { now: () => time });
  const token = (await request("login", post)).headers.get("set-cookie").split(";")[0];
  time += 8 * 60 * 60 * 1000 + 1;
  assert.equal((await (await request("session", { cookie: token })).json()).authenticated, false);
});

test("independent preprovisioned accounts cannot reuse each other's passwords or sessions", async (t) => {
  const second = { username: "Fictional-Guest", scrypt: salt.toString("hex") + ":" + scryptSync("fixture-other-password", salt, 64).toString("hex") };
  const first = { username, scrypt: fixtureEnv.VIDEOMEET_AUTH_SCRYPT };
  assert.equal(authConfig({ ...fixtureEnv, VIDEOMEET_AUTH_ACCOUNTS_JSON: JSON.stringify([first, { ...first, username: username.toUpperCase() }]) }), null);
  const request = await useApi(t, {}, authConfig({ ...fixtureEnv, VIDEOMEET_AUTH_ACCOUNTS_JSON: JSON.stringify([first, second]) }));
  const bad = await request("login", { ...post, body: { username: second.username, password } });
  assert.equal(bad.status, 401);
  const one = await request("login", post);
  const two = await request("login", { ...post, body: { username: second.username, password: "fixture-other-password" } });
  const cookieOne = one.headers.get("set-cookie").split(";")[0];
  const cookieTwo = two.headers.get("set-cookie").split(";")[0];
  assert.equal((await (await request("session", { cookie: cookieOne })).json()).user.id, "local:" + username);
  assert.equal((await (await request("session", { cookie: cookieTwo })).json()).user.id, "local:fictional-guest");
  await request("logout", {method:"POST", cookie: cookieTwo});
  assert.equal((await (await request("session", {cookie:cookieOne})).json()).authenticated, true);
});

test("signup requires an explicitly configured durable store", async (t) => {
  const request = await useApi(t);
  assert.equal((await request("signup", post)).status, 503);
});

test("created accounts, independent cookies, and throttle survive reopen", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "videomeet-auth-fixture-"));
  const path = join(dir, "auth.sqlite");
  const config = authConfig({ VIDEOMEET_AUTH_ENABLED:"true", VIDEOMEET_AUTH_ORIGIN:origin, VIDEOMEET_AUTH_DB_PATH:path });
  assert.ok(config);
  const first = await useApi(t, { maxAttempts: 5 }, config);
  const secondSignup = { ...post, body: { username:"Other-Fictional", password:"other-fictional-password" } };
  assert.equal((await first("signup", { ...post, body: { username: "x", password } })).status,400);
  const a = await first("signup", post);
  const b = await first("signup", secondSignup);
  assert.equal(a.status,201); assert.equal(b.status,201);
  const cookieA = a.headers.get("set-cookie").split(";")[0];
  const cookieB = b.headers.get("set-cookie").split(";")[0];
  const idA=(await a.json()).user.id; const idB=(await b.json()).user.id;
  assert.notEqual(idA,idB);
  assert.equal((await first("signup", { ...post, body: { username:username.toUpperCase(),password } })).status,409);
  assert.equal((await first("login", { ...post, body: { username:"Other-Fictional", password } })).status,401);
  await first.stop();
  const now = Date.now();
  let clock = now;
  const restarted = await useApi(t, { now:()=>clock, maxAttempts:5 }, config);
  try {
    assert.equal((await restarted("login", post)).status,429);
    assert.equal((await (await restarted("session",{cookie:cookieA})).json()).user.id,idA);
    assert.equal((await (await restarted("session",{cookie:cookieB})).json()).user.id,idB);
    assert.equal((await restarted("logout",{method:"POST",cookie:cookieA})).status,204);
    assert.equal((await (await restarted("session",{cookie:cookieA})).json()).authenticated,false);
    assert.equal((await (await restarted("session",{cookie:cookieB})).json()).authenticated,true);
    clock += 61_000;
    assert.equal((await (await restarted("login",post)).json()).user.id,idA);
    const disk = new DatabaseSync(path,{readOnly:true});
    try {
      const persisted=disk.prepare("SELECT salt,expected FROM accounts").all();
      assert.equal(persisted.length,2);
      assert.notDeepEqual(persisted[0].salt,persisted[1].salt);
      assert.equal(persisted[0].expected.byteLength,64);
      const storedTokens=disk.prepare("SELECT key FROM sessions").all().map(r=>r.key);
      assert.ok(storedTokens.every(key=>!cookieA.endsWith(key)&&!cookieB.endsWith(key)));
    } finally { disk.close(); }
  } finally {
    await restarted.stop();
    await rm(dir,{recursive:true,force:true});
  }
});

test("recovery codes are hashed, survive restart, rotate, and reset once across concurrent requests", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "videomeet-recov-fixture-"));
  const dbPath = join(dir, "auth.sqlite");
  const config = authConfig({ VIDEOMEET_AUTH_ENABLED:"true", VIDEOMEET_AUTH_ORIGIN:origin, VIDEOMEET_AUTH_DB_PATH:dbPath });
  const api = await useApi(t, {maxAttempts:30},config);
  const postBody = (body,cookie) => ({method:"POST",body,cookie});
  const readCookie = (r) => r.headers.get("set-cookie").split(";")[0];
  let restarted;
  try {
    const signup = await api("signup",post);
    const owner = await signup.json();
    const cookie = readCookie(signup);
    const duplicateDevice = readCookie(await api("login",post));
    const other = readCookie(await api("signup",postBody({username:"Fictional-Outsider",password:"other-fixture-password"})));
    assert.equal((await api("recovery-codes",postBody({password}))).status,401);
    assert.equal((await api("recovery-codes",postBody({password:"wrong"},cookie))).status,401);
    const first = await api("recovery-codes",postBody({password},cookie));
    assert.equal(first.status,201);
    assert.equal(first.headers.get("cache-control"),"no-store");
    const original = (await first.json()).codes;
    assert.equal(original.length,8);
    assert.equal(new Set(original).size,8);
    const second = await api("recovery-codes",postBody({password},cookie));
    const codes = (await second.json()).codes;
    assert.ok(codes.every(code=>!original.includes(code)));
    assert.deepEqual(await (await api("recovery-codes",{cookie})).json(),{remaining:8});
    const disk = new DatabaseSync(dbPath,{readOnly:true});
    try {
      const hashes = disk.prepare("SELECT digest FROM recovery_codes").all();
      assert.equal(hashes.length,8);
      assert.ok(hashes.every(({digest})=> /^[a-f0-9]{64}$/.test(digest) && !codes.some(code=>code.replaceAll("-","").toLowerCase()===digest)));
    } finally { disk.close(); }
    await api.stop();

    restarted = await useApi(t,{maxAttempts:30},config);
    const newPassword="updated-fictional-password";
    const recover = (code, target=username) => restarted("recover",postBody({username:target,code,newPassword}));
    assert.equal((await recover(original[0])).status,401);
    assert.equal((await recover(codes[0],"Fictional-Outsider")).status,401);
    const race = await Promise.all([recover(codes[0]),recover(codes[0].toLowerCase().replaceAll("-",""))]);
    assert.deepEqual(race.map(r=>r.status).sort(),[204,401]);
    assert.equal((await recover(codes[1])).status,401);
    for (const token of [cookie,duplicateDevice]) {
      assert.deepEqual(await (await restarted("session",{cookie:token})).json(),{authenticated:false});
    }
    assert.equal((await (await restarted("session",{cookie:other})).json()).authenticated,true);
    assert.equal((await restarted("login",post)).status,401);
    const login = await restarted("login",postBody({username,password:newPassword}));
    assert.equal(login.status,200);
    assert.equal((await login.json()).user.id,owner.user.id);
    assert.deepEqual(await (await restarted("recovery-codes",{cookie:readCookie(login)})).json(),{remaining:0});
  } finally {
    await api.stop();
    await restarted?.stop();
    await rm(dir,{recursive:true,force:true});
  }
});

test("live SQLite backup includes fictional identity; restored sessions and codes must be revoked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "videomeet-backup-fixture-"));
  const dbPath=join(dir,"auth.sqlite");
  const target=join(dir,"restored.sqlite");
  const config=authConfig({VIDEOMEET_AUTH_ENABLED:"true",VIDEOMEET_AUTH_ORIGIN:origin,VIDEOMEET_AUTH_DB_PATH:dbPath});
  const api=await useApi(t,{maxAttempts:20},config);
  let restored;
  try {
    const first=await api("signup",post);
    const cookie=first.headers.get("set-cookie").split(";")[0];
    assert.equal((await api("recovery-codes",{method:"POST",body:{password},cookie})).status,201);
    const source=new DatabaseSync(dbPath,{readOnly:true});
    try { await backup(source,target); } finally { source.close(); }
    const disk=new DatabaseSync(target);
    try {
      assert.equal(disk.prepare("SELECT COUNT(*) AS n FROM accounts").get().n,1);
      assert.equal(disk.prepare("SELECT COUNT(*) AS n FROM recovery_codes").get().n,8);
      disk.exec("BEGIN IMMEDIATE; DELETE FROM sessions; DELETE FROM recovery_codes; COMMIT");
    } finally { disk.close(); }
    restored=await useApi(t,{maxAttempts:20},{...config,dbPath:target});
    assert.deepEqual(await (await restored("session",{cookie})).json(),{authenticated:false});
    const login=await restored("login",post);
    assert.equal(login.status,200);
    assert.deepEqual(await (await restored("recovery-codes",{cookie:login.headers.get("set-cookie").split(";")[0]})).json(),{remaining:0});
  } finally {
    await restored?.stop();
    await api.stop();
    await rm(dir,{recursive:true,force:true});
  }
});
