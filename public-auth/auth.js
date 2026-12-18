import express from "express";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { openAuthStore } from "./auth-store.js";

const derive = promisify(scrypt);
const cookieName = (secure) => secure ? "__Host-videomeet_session" : "videomeet_session";
const usernamePattern = /^[a-zA-Z0-9_.-]{3,64}$/;
const recoveryDigest = (code) => hash("videomeet-recovery-v1:" + code);
const hash = (value) => createHash("sha256").update(value).digest("hex");

function readToken(header = "", cookie) {
  const parts = header.split(";").map(part => part.trim()).filter(part => part.startsWith(cookie + "="));
  const token = parts.length === 1 ? parts[0].slice(cookie.length + 1) : null;
  return /^[a-f0-9]{64}$/.test(token ?? "") ? token : null;
}

export function authConfig(env = process.env) {
  if (env.VIDEOMEET_AUTH_ENABLED !== "true") return null;
  try {
    const raw = env.VIDEOMEET_AUTH_ORIGIN;
    const url = new URL(raw);
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if (raw !== url.origin || (!local && url.protocol !== "https:")) return null;
    const list = env.VIDEOMEET_AUTH_ACCOUNTS_JSON;
    if (list?.length > 50000) return null;
    const dbPath = env.VIDEOMEET_AUTH_DB_PATH || null;
    const stagingUri = env.VIDEOMEET_STAGING_MONGODB_URI || null;
    const publicUri = env.VIDEOMEET_PUBLIC_MONGODB_URI || null;
    const stagingOrigin = "https://videomeet-private-call-test.onrender.com";
    if (stagingUri && (publicUri || dbPath || !stagingUri.startsWith("mongodb+srv://") || url.origin !== stagingOrigin)) return null;
    if (publicUri) {
      const target = new URL(publicUri);
      if (dbPath || local || url.origin === stagingOrigin || url.hostname === "localhost" ||
          !url.hostname.includes(".") || target.protocol !== "mongodb+srv:" ||
          !target.hostname.endsWith(".mongodb.net") || target.pathname !== "/videomeet_public" ||
          !target.username || !target.password || target.hash) return null;
    }
    const mongoUri = publicUri || stagingUri;
    const mongoMode = publicUri ? "public" : stagingUri ? "staging" : null;
    const legacy = env.VIDEOMEET_AUTH_USERNAME || env.VIDEOMEET_AUTH_SCRYPT;
    const entries = list ? JSON.parse(list) : legacy ?
      [{ username: env.VIDEOMEET_AUTH_USERNAME, scrypt: env.VIDEOMEET_AUTH_SCRYPT }] : [];
    if (!Array.isArray(entries) || (!dbPath && !mongoUri && !entries.length) || entries.length > 100 || (mongoUri && entries.length) ||
        dbPath === ":memory:" || dbPath?.startsWith("file:")) return null;
    const accounts = new Map();
    for (const entry of entries) {
      const { username, scrypt: credential } = entry ?? {};
      if (typeof username !== "string" || typeof credential !== "string" ||
          !/^[a-zA-Z0-9_.-]{1,64}$/.test(username) ||
          !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(credential)) return null;
      const key = username.toLowerCase();
      if (accounts.has(key)) return null;
      const [salt, expected] = credential.split(":").map((part) => Buffer.from(part, "hex"));
      accounts.set(key, { salt, expected, user: { id: "local:" + key, username } });
    }
    return { origin: url.origin, secure: !local, accounts, dbPath, mongoUri, mongoMode,
      publicSignup: local || env.VIDEOMEET_PUBLIC_SIGNUP === 'true' };
  } catch {
    return null;
  }
}

const handleAsync = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req,res,next)).catch(next);

// Persist registered identities, session hashes and throttle counters when configured.
export function createAuthRouter(config, { now = Date.now, maxAttempts = 5, onSessionsChanged = () => {}, store: externalStore, browserOrigin = () => config?.origin,
    sessionDeadline=Infinity, dedicatedSyntheticCookie=false } = {}) {
  const router = express.Router();
  if (config?.mongoUri && !externalStore) throw new Error("Staging authentication storage was not initialized.");
  const store = config && (externalStore ?? openAuthStore(config.dbPath ?? undefined));
  const persistent = config?.dbPath || config?.mongoUri || externalStore;
  const dummy = { salt: randomBytes(16), expected: randomBytes(64) };
  const duration = 8 * 60 * 60 * 1000;
  const retryWindow = 60 * 1000;
  if(sessionDeadline!==Infinity&&!Number.isSafeInteger(sessionDeadline))throw new TypeError("Invalid session deadline");
  if(dedicatedSyntheticCookie&&(!config?.secure||!Number.isSafeInteger(sessionDeadline)))throw new TypeError("Invalid synthetic cookie setup");
  const COOKIE = dedicatedSyntheticCookie ? "__Host-videomeet_synthetic_session" : cookieName(config?.secure ?? true);
  const cookieOptions = { httpOnly: true, path: "/", secure: config?.secure ?? true, sameSite: "strict" };
  let runningVerifications = 0;

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store").vary("Origin");
    if (!config) return res.status(503).json({ error: "AUTH_DISABLED" });
    const origin = req.get("origin");
    const expectedOrigin = browserOrigin(req);
    if ((origin && origin !== expectedOrigin) ||
        (req.method !== "GET" && origin !== expectedOrigin)) {
      return res.status(403).json({ error: "ORIGIN_NOT_ALLOWED" });
    }
    if (origin === expectedOrigin) {
      res.set({
        "Access-Control-Allow-Origin": expectedOrigin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });

  const identity = (user) => user ? { authenticated: true, user } : { authenticated: false };

  async function consumeSession(req, remove = false) {
    if(now()>=sessionDeadline)return null;
    const token = readToken(req.headers.cookie, COOKIE);
    if (!token) return null;
    const id = hash(token);
    if (remove) { await store.revoke(id); await onSessionsChanged(); return null; }
    return store.session(id, now());
  }

  router.sessionUser = (req) => config ? consumeSession(req) : null;
  router.close = () => store?.close();

  async function startSession(req, res, user, status = 200, verification) {
    const time = now(), expires=Math.min(time+duration,sessionDeadline);
    if(expires<=time)return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    await consumeSession(req, true);
    const token = randomBytes(32).toString("hex");
    if (!await store.addSession(hash(token), user, expires, time, verification)) {
      return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    }
    const maxAge=sessionDeadline===Infinity?duration:expires-now();
    if(maxAge<=0)return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    return res.status(status).cookie(COOKIE, token, { ...cookieOptions, maxAge }).json(identity(user));
  }

  router.get("/session", handleAsync(async (req, res) => {
    res.json(identity(await consumeSession(req)));
  }));

  const parseCredentials = express.json({ limit: "2kb", strict: true });
  const throttle = handleAsync(async (req, res, next) => {
    const key = hash(req.ip || req.socket.remoteAddress || "unknown");
    if (!await store.attempt(key, now(), retryWindow, maxAttempts) || runningVerifications >= 4) {
      return res.set("Retry-After", "60").status(429).json({ error: "TRY_AGAIN_LATER" });
    }
    return next();
  });

  router.post("/login", throttle, parseCredentials, handleAsync(async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== "string" || typeof password !== "string" ||
        username.length > 64 || password.length < 1 || password.length > 256) {
      return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    }
    runningVerifications++;
    let valid;
    const key = username.toLowerCase();
    let registered, account;
    try {
      registered = await store.account(key);
      account = registered ?? config.accounts.get(key);
      const verification = account ?? dummy;
      const actual = await derive(password, verification.salt, 64);
      valid = timingSafeEqual(actual, verification.expected) && Boolean(account);
    } catch {
      return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    } finally {
      runningVerifications--;
    }
    if (!valid) return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    return startSession(req, res, account.user, 200, registered && { key, expected: registered.expected });
  }));

  router.post("/signup", (req, res, next) => {
    if (!persistent || (config.secure && config.publicSignup !== true)) return res.status(503).json({ error: "SIGNUP_UNAVAILABLE" });
    return next();
  }, throttle, handleAsync(async (_req,res,next) => {
    // Count attempts, not creations, before expensive verification. Shared store is authoritative.
    if (config.secure && !await store.attempt("public-signup-global-v1",now(),24*60*60*1000,20)) {
      return res.status(429).json({error:"TRY_AGAIN_LATER"});
    }
    return next();
  }), parseCredentials, handleAsync(async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== "string" || !usernamePattern.test(username) ||
        typeof password !== "string" || password.length < 12 || password.length > 256) {
      return res.status(400).json({ error: "INVALID_SIGNUP" });
    }
    const key = username.toLowerCase();
    const salt = randomBytes(16);
    runningVerifications++;
    let expected;
    try {
      expected = await derive(password, salt, 64);
    } catch {
      return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    } finally {
      runningVerifications--;
    }
    const user = config.accounts.has(key) ? null : await store.signup(key, username, salt, expected);
    if (!user) return res.status(409).json({ error: "USERNAME_UNAVAILABLE" });
    return startSession(req, res, user, 201, { key, expected });
  }));

  const invalidAuth = (res) => res.status(401).json({ error: "INVALID_CREDENTIALS" });
  async function recoverableAccount(req) {
    const user = await consumeSession(req);
    if (!user) return null;
    const key = user.username.toLowerCase();
    const account = await store.account(key);
    return account?.user.id === user.id ? { key, account, user } : null;
  }

  router.get("/recovery-codes", handleAsync(async (req, res) => {
    const owner = await recoverableAccount(req);
    if (!owner) return invalidAuth(res);
    return res.json({ remaining: await store.remainingRecoveryCodes(owner.user.id) });
  }));

  router.post("/recovery-codes", throttle, parseCredentials, handleAsync(async (req, res) => {
    const owner = await recoverableAccount(req);
    const { password } = req.body ?? {};
    if (!owner || typeof password !== "string" || password.length < 1 || password.length > 256) {
      return invalidAuth(res);
    }
    runningVerifications++;
    let derived;
    try {
      derived = await derive(password, owner.account.salt, 64);
    } finally {
      runningVerifications--;
    }
    if (!timingSafeEqual(derived, owner.account.expected)) return invalidAuth(res);
    const rawCodes = Array.from({length:8}, () => randomBytes(16).toString("hex").toUpperCase());
    const sessionKey = hash(readToken(req.headers.cookie, COOKIE));
    if (!await store.replaceRecoveryCodes(owner.key,owner.user.id,owner.account.expected,sessionKey,now(),rawCodes.map(recoveryDigest))) {
      return invalidAuth(res);
    }
    return res.status(201).json({ codes: rawCodes.map((code) => code.match(/.{8}/g).join("-")) });
  }));

  router.post("/recover", throttle, parseCredentials, handleAsync(async (req, res) => {
    if (!persistent) return res.status(503).json({error:"RECOVERY_UNAVAILABLE"});
    const { username, code, newPassword } = req.body ?? {};
    if (typeof username !== "string" || !usernamePattern.test(username) ||
        typeof code !== "string" || !/^(?:[A-Fa-f0-9]{32}|[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{8}){3})$/.test(code) ||
        typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 256) {
      return invalidAuth(res);
    }
    const normalized = code.replaceAll("-", "").toUpperCase();
    const salt = randomBytes(16);
    runningVerifications++;
    let expected;
    try {
      expected = await derive(newPassword, salt, 64);
    } finally {
      runningVerifications--;
    }
    if (!await store.resetWithRecoveryCode(username.toLowerCase(), recoveryDigest(normalized), salt, expected)) {
      return invalidAuth(res);
    }
    await onSessionsChanged();
    return res.clearCookie(COOKIE, cookieOptions).sendStatus(204);
  }));

  if (config?.mongoMode === "public") router.post("/delete-account", throttle, parseCredentials, handleAsync(async (req,res) => {
    const {password} = req.body ?? {};
    if (typeof password !== "string" || password.length < 1 || password.length > 256 ||
        Object.keys(req.body ?? {}).length !== 1) return invalidAuth(res);
    const owner = await recoverableAccount(req);
    if (!owner) return invalidAuth(res);
    runningVerifications++;
    let derived;
    try { derived = await derive(password,owner.account.salt,64); }
    finally { runningVerifications--; }
    if (!timingSafeEqual(derived,owner.account.expected)) return invalidAuth(res);
    const sessionKey = hash(readToken(req.headers.cookie,COOKIE));
    if (!await store.deleteAccount(owner.key,owner.user.id,owner.account.expected,sessionKey,now())) return invalidAuth(res);
    await onSessionsChanged();
    return res.clearCookie(COOKIE,cookieOptions).sendStatus(204);
  }));

  router.post("/logout", handleAsync(async (req, res) => {
    await consumeSession(req, true);
    res.clearCookie(COOKIE, cookieOptions).sendStatus(204);
  }));

  router.use((error, req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "BODY_TOO_LARGE" });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "INVALID_JSON" });
    if (res.headersSent) return next(error);
    return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
  });

  return router;
}
