import assert from "node:assert/strict";
import { createHmac, scryptSync } from "node:crypto";
import { request } from "node:http";
import test from "node:test";
import { openAuthStore } from "./auth-store.js";
import { createVideoMeetServer, readVideoMeetConfig } from "./server.js";

const direct = "https://render-account.example.test";
const browser = "https://video.example.test";
const signedSite = "https://fixture-video.netlify.app";
const secret = "fictional-test-proxy-secret-never-deploy";
const siteId = "a8384fe9-4bf2-4424-aa5d-4054b56cf124";
const password = "fictional-test-password-never-deploy";
const username = "fixture-pilot";
const salt = Buffer.alloc(16, 6);
const env = {
  VIDEOMEET_AUTH_ENABLED: "true",
  VIDEOMEET_AUTH_ORIGIN: direct,
  VIDEOMEET_PUBLIC_MONGODB_URI: "mongodb+srv://fixture:fixture@isolated.mongodb.net/videomeet_public",
  VIDEOMEET_PUBLIC_SIGNUP: "true",
  VIDEOMEET_NETLIFY_PROXY_ENABLED: "true",
  VIDEOMEET_NETLIFY_BROWSER_ORIGIN: browser,
  VIDEOMEET_NETLIFY_SIGNED_SITE_URL: signedSite,
  VIDEOMEET_NETLIFY_UPSTREAM_ORIGIN: direct,
  VIDEOMEET_NETLIFY_SITE_ID: siteId,
  VIDEOMEET_NETLIFY_PROXY_SECRET: secret,
};

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const epoch = 1765840000000;
function sign(claims = {}, header = { alg: "HS256" }, key = secret) {
  const message = encode(header) + "." + encode({ iss: "netlify", exp: epoch / 1000 + 600,
    deploy_context: "production", netlify_id: siteId, site_url: signedSite, ...claims });
  return message + "." + createHmac("sha256", key).update(message).digest("base64url");
}

async function setup(t, config = readVideoMeetConfig(env)) {
  const store = openAuthStore();
  await store.signup(username, username, salt, scryptSync(password, salt, 64));
  const runtime = createVideoMeetServer(config, { authStore: store, now: () => epoch });
  await new Promise(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
  t.after(() => runtime.close());
  return (path, { method = "GET", headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const payload = body && JSON.stringify(body);
    const req = request({ host: "127.0.0.1", port: runtime.server.address().port, path, method,
      headers: { Host: new URL(direct).host, ...(body && { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }), ...headers },
    }, res => {
      let result = "";
      res.setEncoding("utf8");
      res.on("data", chunk => result += chunk);
      res.on("end", () => resolve({status: res.statusCode, headers:res.headers, result}));
    });
    req.on("error", reject);
    req.end(payload || undefined);
  });
}
const proxyHeaders = { Origin: browser, "Sec-Fetch-Site": "same-origin", "x-nf-sign": sign() };
const postLogin = headers => ({ method: "POST", headers, body: { username, password } });

test("proxy mode is off by default and refuses incomplete or mismatched launch configuration", async t => {
  const cfg = readVideoMeetConfig({ ...env, VIDEOMEET_NETLIFY_PROXY_ENABLED: "false" });
  assert.equal(cfg.netlifyProxy, undefined);
  const api = await setup(t, cfg);
  const absent = await api("/netlify/videomeet/config", { headers: proxyHeaders });
  assert.equal(absent.status, 404);
  assert.equal(absent.headers["cache-control"], "no-store");
  for (const badEnv of [{ ...env, VIDEOMEET_NETLIFY_PROXY_SECRET: "" }, { ...env, VIDEOMEET_NETLIFY_UPSTREAM_ORIGIN: browser }]) {
    const misconfigured = readVideoMeetConfig(badEnv);
    assert.equal(misconfigured.netlifyProxy, undefined);
    assert.equal(misconfigured.netlifyProxyMisconfigured, true);
    const rollback = await setup(t, misconfigured);
    assert.equal((await rollback("/netlify/videomeet/config", { headers: proxyHeaders })).status, 404);
    assert.equal((await rollback("/auth/login", postLogin({ Origin: direct }))).status, 200);
  }
});

test("first-party Netlify origin reads calls-off config, creates host-only session and clears it", async t => {
  const api = await setup(t);
  const config = await api("/netlify/videomeet/config", { headers: { "x-nf-sign": sign(), "Sec-Fetch-Site": "same-origin" } });
  assert.equal(config.status, 200);
  assert.deepEqual(JSON.parse(config.result), { mode: "product", callMode: "off", signupEnabled: true, accountDeletionEnabled: false });
  assert.equal(config.headers["cache-control"], "no-store");
  const login = await api("/netlify/auth/login", postLogin(proxyHeaders));
  assert.equal(login.status, 200);
  assert.equal(login.headers["cache-control"], "no-store");
  const setCookie = login.headers["set-cookie"][0];
  assert.match(setCookie, /^__Host-videomeet_session=.*Path=\/;.*HttpOnly; Secure; SameSite=Strict/i);
  assert.doesNotMatch(setCookie, /domain=/i);
  const cookie = setCookie.split(";")[0];
  const session = await api("/netlify/auth/session", { headers: { ...proxyHeaders, Cookie: cookie } });
  assert.equal(JSON.parse(session.result).user.username, username);
  const logout = await api("/netlify/auth/logout", { method: "POST", headers: { ...proxyHeaders, Cookie: cookie } });
  assert.equal(logout.status, 204);
  assert.match(logout.headers["set-cookie"][0], /^__Host-videomeet_session=;/i);
  const after = await api("/netlify/auth/session", { headers: { ...proxyHeaders, Cookie: cookie } });
  assert.deepEqual(JSON.parse(after.result), { authenticated: false });
});

test("wrong origins, upstream host, signatures and claims are rejected and cache disabled", async t => {
  const api = await setup(t);
  for (const headers of [
    { ...proxyHeaders, "x-nf-sign": "" },
    { ...proxyHeaders, "x-nf-sign": sign({}, { alg: "none" }) },
    { ...proxyHeaders, "x-nf-sign": sign({}, { alg: "HS256" }, "wrong-fixture-key") },
    { ...proxyHeaders, "x-nf-sign": sign({ deploy_context: "deploy-preview" }) },
    { ...proxyHeaders, "x-nf-sign": sign({ exp: epoch / 1000 }) },
    { ...proxyHeaders, "x-nf-sign": sign({ site_url: "https://different.example.test" }) },
    { ...proxyHeaders, "x-nf-sign": sign({ netlify_id: "another-site" }) },
    { ...proxyHeaders, "x-nf-sign": sign({ iss: "other" }) },
    { ...proxyHeaders, Origin: "https://another.example.test", "X-Forwarded-Host": new URL(browser).host },
    { ...proxyHeaders, Origin: "" },
    { ...proxyHeaders, "Sec-Fetch-Site": "cross-site" },
    { ...proxyHeaders, Host: "forged.example.test", "X-Forwarded-Host": new URL(direct).host },
  ]) {
    const result = await api("/netlify/auth/login", postLogin(headers));
    assert.equal(result.status, 403);
    assert.equal(result.headers["cache-control"], "no-store");
    assert.equal(result.headers["set-cookie"], undefined);
  }
  assert.equal((await api("/netlify/videomeet/relay", { method: "POST", headers: proxyHeaders })).status, 404);
  assert.equal((await api("/netlify/auth/recovery-codes", { headers: proxyHeaders })).status, 404);
  assert.equal((await api("/netlify/socket.io/", { headers: proxyHeaders })).status, 404);
});

test("direct Render account ingress stays isolated and usable", async t => {
  const api = await setup(t);
  assert.equal((await api("/auth/login", postLogin(proxyHeaders))).status, 403);
  const login = await api("/auth/login", postLogin({ Origin: direct }));
  assert.equal(login.status, 200);
  const cookie = login.headers["set-cookie"][0].split(";")[0];
  const response = await api("/auth/session", { headers: { Cookie: cookie } });
  assert.equal(JSON.parse(response.result).user.username, username);
  assert.equal((await api("/auth/logout", { method: "POST", headers: { Origin: direct, Cookie: cookie } })).status, 204);
});
