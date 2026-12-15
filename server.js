import express from "express";
import { createServer } from "node:http";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Server } from "socket.io";
import { authConfig, createAuthRouter } from "./auth.js";
import { registerCallSignaling } from "./signaling.js";

export function readVideoMeetConfig(env = process.env) {
  const auth = authConfig(env);
  if (env.VIDEOMEET_AUTH_ENABLED === "true" && (!auth || !auth.dbPath)) {
    throw new Error("Product mode requires a valid VideoMeet origin and a persistent auth database path.");
  }
  if (auth && !auth.secure && env.VIDEOMEET_ALLOW_INSECURE_LOOPBACK !== "true") {
    throw new Error("Product mode requires HTTPS; opt in explicitly to a loopback-only test.");
  }
  return { auth, uiDir: env.VIDEOMEET_UI_DIR || null };
}

export function createVideoMeetServer({ auth = null, uiDir = null } = {}, {
  now = Date.now, sessionSweepMs = 10_000,
} = {}) {
  const root = uiDir === null ? null : realpathSync(uiDir);
  if (root && !statSync(join(root, "index.html")).isFile()) throw new Error("Expected a built VideoMeet UI.");
  if (root && auth?.dbPath) {
    const configured = resolve(auth.dbPath);
    const actual = existsSync(configured) ? realpathSync(configured) : join(realpathSync(dirname(configured)), basename(configured));
    for (const path of [configured, actual]) {
      const local = relative(root, path);
      if (!local || (!isAbsolute(local) && !/^\.\.(?:[\\/]|$)/.test(local))) {
        throw new Error("The private auth database must be outside the public UI folder.");
      }
    }
  }
  const app = express().disable("x-powered-by");
  const server = createServer(app);
  const io = new Server(server, { serveClient: false, maxHttpBufferSize: 64 * 1024 });
  const appHost = auth ? new URL(auth.origin).host : null;
  const sameOrigin = (req, strict = false) => {
    if (!auth || req.headers.host !== appHost) return false;
    const { origin, "sec-fetch-site": site } = req.headers;
    if (site && site !== "same-origin" && (strict || site !== "none")) return false;
    return origin === auth.origin || (!strict && origin == null);
  };
  const recheckSockets = () => {
    for (const socket of io.sockets.sockets.values()) {
      if (!isEligible(socket)) socket.disconnect(true);
    }
  };
  const users = createAuthRouter(auth, { now, onSessionsChanged: recheckSockets });
  const sessionUser = (req) => {
    try { return users.sessionUser(req); }
    catch { return null; }
  };
  const isEligible = (socket) => {
    return Boolean(socket.data.userId && sessionUser(socket.request)?.id === socket.data.userId);
  };

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.use(["/auth", "/videomeet"], (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (auth && !sameOrigin(req)) return res.sendStatus(403);
    next();
  });
  app.get("/videomeet/config", (_req, res) => res.json({ mode: auth ? "product" : "sample" }));
  app.use("/auth", users);
  if (root) {
    app.use(express.static(root, { dotfiles: "deny", index: false, redirect: false }));
    app.get(["/", "/screening", "/screening/*"], (_req, res) => {
      res.set("Cache-Control", "no-cache").sendFile(join(root, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => res.send("Server is running."));
  }

  // Engine.IO middleware checks both initial handshakes and subsequent polling/upgrade.
  // Same-origin browser polling GET may omit Origin. POST and upgrades must include it.
  io.engine.use((req, _res, next) => {
    const strict = req.method !== "GET" || Boolean(req.headers.upgrade);
    if (!sameOrigin(req, strict) || !sessionUser(req)) return next(Error("Admission required"));
    return next();
  });
  io.use((socket, next) => {
    const user = sessionUser(socket.request);
    if (!user) return next(Error("Admission required"));
    socket.data.userId = user.id;
    return next();
  });
  io.on("connection", (socket) => socket.use((_packet, next) => {
    if (isEligible(socket)) return next();
    socket.disconnect(true);
  }));
  registerCallSignaling(io, { isEligible });
  const sweep = setInterval(recheckSockets, sessionSweepMs);
  sweep.unref();
  server.once("close", () => { clearInterval(sweep); users.close(); });
  return { app, server, io, close: () => io.close() };
}
