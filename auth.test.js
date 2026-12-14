import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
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
  app.use("/auth", createAuthRouter(config, options));
  const http = createServer(app);
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve, reject) => http.close((error) => error ? reject(error) : resolve())));
  const base = "http://127.0.0.1:" + http.address().port;
  return (endpoint, { method = "GET", body, cookie, askOrigin = origin } = {}) => {
    const headers = {};
    if (askOrigin) headers.Origin = askOrigin;
    if (cookie) headers.Cookie = cookie;
    if (body) headers["Content-Type"] = "application/json";
    return fetch(base + "/auth/" + endpoint, { method, headers, body: body ? JSON.stringify(body) : undefined });
  };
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
  assert.match(setCookie, /SameSite=Lax/);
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
