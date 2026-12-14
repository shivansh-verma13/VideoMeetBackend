import express from "express";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { openAuthStore } from "./auth-store.js";

const derive = promisify(scrypt);
const COOKIE = "videomeet_session";
const hash = (value) => createHash("sha256").update(value).digest("hex");

function readToken(header = "") {
  const raw = header.split(/;\s*/).find((part) => part.startsWith(COOKIE + "="));
  const token = raw?.slice(COOKIE.length + 1);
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
    const legacy = env.VIDEOMEET_AUTH_USERNAME || env.VIDEOMEET_AUTH_SCRYPT;
    const entries = list ? JSON.parse(list) : legacy ?
      [{ username: env.VIDEOMEET_AUTH_USERNAME, scrypt: env.VIDEOMEET_AUTH_SCRYPT }] : [];
    if (!Array.isArray(entries) || (!dbPath && !entries.length) || entries.length > 100 ||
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
    return { origin: url.origin, secure: !local, accounts, dbPath };
  } catch {
    return null;
  }
}

// Persist registered identities, session hashes and throttle counters when configured.
export function createAuthRouter(config, { now = Date.now, maxAttempts = 5 } = {}) {
  const router = express.Router();
  const store = config && openAuthStore(config.dbPath ?? undefined);
  const dummy = { salt: randomBytes(16), expected: randomBytes(64) };
  const duration = 8 * 60 * 60 * 1000;
  const retryWindow = 60 * 1000;
  const cookieOptions = { httpOnly: true, path: "/auth", secure: config?.secure ?? true,
    sameSite: config?.secure ? "none" : "lax" };
  let runningVerifications = 0;

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store").vary("Origin");
    if (!config) return res.status(503).json({ error: "AUTH_DISABLED" });
    const origin = req.get("origin");
    if ((origin && origin !== config.origin) ||
        (req.method !== "GET" && origin !== config.origin)) {
      return res.status(403).json({ error: "ORIGIN_NOT_ALLOWED" });
    }
    if (origin === config.origin) {
      res.set({
        "Access-Control-Allow-Origin": config.origin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
      });
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });

  const identity = (user) => user ? { authenticated: true, user } : { authenticated: false };

  function consumeSession(req, remove = false) {
    const token = readToken(req.get("cookie"));
    if (!token) return null;
    const id = hash(token);
    if (remove) { store.revoke(id); return null; }
    return store.session(id, now());
  }

  router.sessionUser = (req) => config ? consumeSession(req) : null;
  router.close = () => store?.close();

  function startSession(req, res, user, status = 200) {
    const time = now();
    consumeSession(req, true);
    const token = randomBytes(32).toString("hex");
    if (!store.addSession(hash(token), user, time + duration, time)) {
      return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    }
    return res.status(status).cookie(COOKIE, token, { ...cookieOptions, maxAge: duration }).json(identity(user));
  }

  router.get("/session", (req, res) => {
    res.json(identity(consumeSession(req)));
  });

  const handleAsync = (fn) => (req, res, next) => Promise.resolve(fn(req,res)).catch(next);
  const parseCredentials = express.json({ limit: "2kb", strict: true });
  function throttle(req, res, next) {
    const key = hash(req.ip || req.socket.remoteAddress || "unknown");
    if (runningVerifications >= 4 || !store.attempt(key, now(), retryWindow, maxAttempts)) {
      return res.set("Retry-After", "60").status(429).json({ error: "TRY_AGAIN_LATER" });
    }
    return next();
  }

  router.post("/login", throttle, parseCredentials, handleAsync(async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== "string" || typeof password !== "string" ||
        username.length > 64 || password.length < 1 || password.length > 256) {
      return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    }
    runningVerifications++;
    let valid;
    const key = username.toLowerCase();
    const account = store.account(key) ?? config.accounts.get(key);
    const verification = account ?? dummy;
    try {
      const actual = await derive(password, verification.salt, 64);
      valid = timingSafeEqual(actual, verification.expected) && Boolean(account);
    } catch {
      return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    } finally {
      runningVerifications--;
    }
    if (!valid) return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    return startSession(req, res, account.user);
  }));

  router.post("/signup", (req, res, next) => {
    if (!config.dbPath) return res.status(503).json({ error: "SIGNUP_UNAVAILABLE" });
    return next();
  }, throttle, parseCredentials, handleAsync(async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== "string" || !/^[a-zA-Z0-9_.-]{3,64}$/.test(username) ||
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
    const user = config.accounts.has(key) ? null : store.signup(key, username, salt, expected);
    if (!user) return res.status(409).json({ error: "USERNAME_UNAVAILABLE" });
    return startSession(req, res, user, 201);
  }));

  router.post("/logout", (req, res) => {
    consumeSession(req, true);
    res.clearCookie(COOKIE, cookieOptions).sendStatus(204);
  });

  router.use((error, req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "BODY_TOO_LARGE" });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "INVALID_JSON" });
    if (res.headersSent) return next(error);
    return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
  });

  return router;
}
