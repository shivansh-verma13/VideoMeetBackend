import express from "express";
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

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
    const username = env.VIDEOMEET_AUTH_USERNAME;
    const credential = env.VIDEOMEET_AUTH_SCRYPT;
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(username ?? "") ||
        !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(credential ?? "")) return null;
    const [salt, expected] = credential.split(":").map((part) => Buffer.from(part, "hex"));
    return { origin: url.origin, secure: !local, username, salt, expected };
  } catch {
    return null;
  }
}

// One configured account and process-local stores for the opt-in local slice.
export function createAuthRouter(config, { now = Date.now, maxAttempts = 5 } = {}) {
  const router = express.Router();
  const sessions = new Map();
  const attempts = new Map();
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

  const identity = () => ({
    authenticated: true,
    user: { id: "local:" + config.username, username: config.username },
  });

  function consumeSession(req, remove = false) {
    const token = readToken(req.get("cookie"));
    if (!token) return false;
    const id = hash(token);
    const session = sessions.get(id);
    if (session && (remove || session.expires <= now())) sessions.delete(id);
    return Boolean(session && session.expires > now());
  }

  router.get("/session", (req, res) => {
    res.json(consumeSession(req) ? identity() : { authenticated: false });
  });

  const parseCredentials = express.json({ limit: "2kb", strict: true });
  router.post("/login", parseCredentials, async (req, res) => {
    const time = now();
    for (const [key, entry] of attempts) if (entry.until <= time) attempts.delete(key);
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const entry = attempts.get(key) ?? { count: 0, until: time + retryWindow };
    if (entry.count >= maxAttempts || (attempts.size >= 10000 && !attempts.has(key)) ||
        runningVerifications >= 4) {
      return res.set("Retry-After", String(Math.max(1, Math.ceil((entry.until - time) / 1000))))
        .status(429).json({ error: "TRY_AGAIN_LATER" });
    }
    entry.count++;
    attempts.set(key, entry);
    const { username, password } = req.body ?? {};
    if (typeof username !== "string" || typeof password !== "string" ||
        username.length > 64 || password.length < 1 || password.length > 256) {
      return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    }
    runningVerifications++;
    let valid;
    try {
      const actual = await derive(password, config.salt, 64);
      valid = timingSafeEqual(actual, config.expected) && username === config.username;
    } catch {
      return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    } finally {
      runningVerifications--;
    }
    if (!valid) return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    for (const [id, session] of sessions) if (session.expires <= now()) sessions.delete(id);
    if (sessions.size >= 1000) return res.status(503).json({ error: "AUTH_UNAVAILABLE" });
    consumeSession(req, true);
    const token = randomBytes(32).toString("hex");
    sessions.set(hash(token), { expires: now() + duration });
    return res.cookie(COOKIE, token, { ...cookieOptions, maxAge: duration }).json(identity());
  });

  router.post("/logout", (req, res) => {
    consumeSession(req, true);
    res.clearCookie(COOKIE, cookieOptions).sendStatus(204);
  });

  router.use((error, req, res, next) => {
    if (error.type === "entity.too.large") return res.status(413).json({ error: "BODY_TOO_LARGE" });
    if (error.type === "entity.parse.failed") return res.status(400).json({ error: "INVALID_JSON" });
    return next(error);
  });

  return router;
}
