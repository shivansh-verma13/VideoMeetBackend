import express from "express";
import { createServer } from "node:http";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Server } from "socket.io";
import { authConfig, createAuthRouter } from "./auth.js";
import { isVerifiedNetlifyRequest, readNetlifyProxyConfig } from "./netlify-proxy.js";
import { CALL_BROWSER_ORIGIN, createNetlifyCallTickets, isDirectNetlifyWebSocket, localCallSessionKey, netlifyCallSessionKey } from "./netlify-call-tickets.js";
import { registerCallSignaling } from "./signaling.js";
import { createCallRooms } from "./call-rooms.js";
import { openPublicPrep } from "./meeting-ai/public-prep-route.mjs";

import { createPublicCallScope } from "./meeting-ai/public-call-scope.mjs";
import { openPublicCallRoutes } from "./meeting-ai/public-call-routes.mjs";
import { openPublicHistory } from "./meeting-ai/public-history-routes.mjs";
import { createPublicNotesExport } from "./meeting-ai/public-notes-export.mjs";
import { openRecapRoutes } from "./meeting-ai/recap-routes.mjs";
import { FEATURES_OFF, featureAllows, readFeatureSwitches } from "./feature-switches.js";
import { assertLocalAuth, assertNotHosted, createLocalMeetingAI, readLocalMeetingAI, requireLoopbackListener } from "./meeting-ai/local-meeting-ai.mjs";

export function readVideoMeetConfig(env = process.env) {
  const auth = authConfig(env);
  if (env.VIDEOMEET_AUTH_ENABLED === "true" && (!auth || !(auth.dbPath || auth.mongoUri))) {
    throw new Error("Product mode requires a valid VideoMeet origin and an explicit persistent auth database.");
  }
  if (auth && !auth.secure && env.VIDEOMEET_ALLOW_INSECURE_LOOPBACK !== "true") {
    throw new Error("Product mode requires HTTPS; opt in explicitly to a loopback-only test.");
  }
  const base = {
    auth, uiDir: env.VIDEOMEET_UI_DIR || null,
    ...(readLocalMeetingAI(env, auth) && { localMeetingAI: true }),
    // Loopback calls between two browsers on one computer need no STUN server.
    ...(auth && !auth.secure && env.VIDEOMEET_LOCAL_ICE === "none" && { localIceDisabled: true }),
  };
  const features = readFeatureSwitches(env);
  if (features.recapDrafts !== "off" || features.callLinks !== "off") base.features = features;
  try {
    const netlifyProxy = readNetlifyProxyConfig(env, auth);
    return netlifyProxy ? { ...base, netlifyProxy } : base;
  } catch {
    // Keep the existing Render account ingress available if the optional
    // Netlify trust configuration is incomplete or invalid.
    return { ...base, netlifyProxyMisconfigured: true };
  }
}

export function createVideoMeetServer({ auth = null, uiDir = null, netlifyProxy = null, localMeetingAI = false, localIceDisabled = false, features = FEATURES_OFF } = {}, {
  now = Date.now, sessionSweepMs = 10_000, authStore, relayBudget, betaCanSignal, netlifyCallPilot, publicMeetingPrep, publicMeetingLive, publicNotesEnv, semanticSearch,
} = {}) {
  if (localMeetingAI) {
    // Checked again here because a config object can be built without readVideoMeetConfig.
    assertNotHosted(process.env);
    assertLocalAuth(auth);
    if (netlifyProxy || netlifyCallPilot || authStore || relayBudget || betaCanSignal || publicMeetingLive || publicMeetingPrep || publicNotesEnv) {
      throw new Error("Local meeting AI cannot be combined with hosted VideoMeet services.");
    }
  }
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
  if (localMeetingAI) requireLoopbackListener(server);
  const io = new Server(server, { serveClient: false, ...(netlifyCallPilot ? {connectTimeout:5000} : {}), maxHttpBufferSize: 64 * 1024 });
  const directBindings = new WeakMap();
  const localBindings = new WeakMap();
  const activeNetlifySockets = new Map();
  const appHost = auth ? new URL(auth.origin).host : null;
  const sameOrigin = (req, strict = false) => {
    if (!auth || req.headers.host !== appHost) return false;
    const { origin, "sec-fetch-site": site } = req.headers;
    if (site && site !== "same-origin" && (strict || site !== "none")) return false;
    return origin === auth.origin || (!strict && origin == null);
  };
  const recheckSockets = async () => {
    const sockets = [...io.sockets.sockets.values()];
    for (let start = 0; start < sockets.length; start += 12) {
      await Promise.all(sockets.slice(start, start + 12).map(async (socket) => {
        if (!await isEligible(socket)) socket.disconnect(true);
      }));
    }
  };
  const trustedProxyOrigins = new WeakMap();
  const users = createAuthRouter(auth, {
    now, onSessionsChanged: recheckSockets, store: authStore,
    browserOrigin: req => trustedProxyOrigins.get(req) ?? auth?.origin,
  });
  const sessionUser = async (req) => {
    try { return await users.sessionUser(req); }
    catch { return null; }
  };
  const inviteCalls = Boolean(auth && relayBudget && betaCanSignal);
  const localDirectCalls = Boolean(auth && !auth.secure && !relayBudget && !betaCanSignal);
  const canSignal = async (user) => {
    try { return !!user && (localDirectCalls || (inviteCalls && (await betaCanSignal(user.id)) === true)); }
    catch { return false; }
  };
  // Call links are local-only for now. Hosted modes get no registry, routes or socket events.
  const callRooms = localDirectCalls ? createCallRooms({ now, attempt: users.attempt }) : null;
  const localAI = localMeetingAI ? createLocalMeetingAI({ now, semantic: semanticSearch }) : null;
  const meetingLive = localAI ?? publicMeetingLive;
  const publicPilot = auth?.secure && auth.mongoMode === "public" && netlifyProxy?.origin === CALL_BROWSER_ORIGIN
    && netlifyCallPilot && typeof authStore?.session === "function" ? netlifyCallPilot : null;
  const tickets = publicPilot ? createNetlifyCallTickets({
    store:publicPilot.ticketStore, session:(key,at)=>authStore.session(key,at),
    canSignal:id=>publicPilot.canSignal(id), now,
  }) : null;
  const isEligible = async (socket) => {
    if (directBindings.has(socket)) return socket.connected && await tickets.valid(directBindings.get(socket));
    const user = await sessionUser(socket.request);
    return Boolean(socket.connected && socket.data.userId && user?.id === socket.data.userId && await canSignal(user));
  };

  // Explicit injection only: the production launcher still leaves this off.
  const publicHistory=typeof meetingLive?.history?.persistClosed==="function" ? meetingLive.history : null;
  // During a hosted rehearsal, AI is visible and usable only by the named
  // test accounts. This restriction never changes call admission.
  const rehearsalIds=meetingLive?.rehearsalIds;
  const aiAccountAllowed=id=>!rehearsalIds || rehearsalIds.has(id);
  const aiSessionUser=async req=>{
    const user=await sessionUser(req);
    if(rehearsalIds && (!user || !aiAccountAllowed(user.id)) && req.originalUrl.startsWith("/netlify/meeting-ai/")) {
      console.warn("AI rehearsal request denied",{route:req.path.split("?")[0],
        hasCookie:typeof req.headers.cookie==="string",authenticated:Boolean(user)});
    }
    return user&&aiAccountAllowed(user.id)?user:null;
  };
  const publicCallScope=(tickets || localAI) && meetingLive?.enabled===true
    ? createPublicCallScope({getBinding:socket=>{
      const binding=(localAI ? localBindings : directBindings).get(socket);
      return binding&&aiAccountAllowed(binding.userId)?binding:null;
    }, isEligible, history:publicHistory, semantic:meetingLive.semantic, now}) : null;

  const publicNotes=publicCallScope && publicHistory && publicNotesEnv
    ? createPublicNotesExport({env:publicNotesEnv,history:publicHistory,sessionUser:aiSessionUser}) : null;

  // Recap drafts on a host need the saved-lines routes, a draft store and the switch.
  // Local mode always has them and ignores the switch.
  const hostedRecaps=!localAI && publicCallScope && publicHistory && features.recapDrafts!=="off"
    ? meetingLive.recaps : null;
  const recapAllowed=id=>featureAllows(features,"recapDrafts",id);
  const recapRoutes=localAI ? openRecapRoutes(localAI.recaps,sessionUser)
    : hostedRecaps ? openRecapRoutes(hostedRecaps,aiSessionUser,{allowed:recapAllowed,writesPerMinute:60,now}) : null;

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.use(["/auth", "/videomeet"], (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (auth && !sameOrigin(req)) return res.sendStatus(403);
    next();
  });
  // Local meeting AI is same-origin. Every write must also carry this origin.
  if (localAI) app.use("/meeting-ai", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (!sameOrigin(req, req.method !== "GET" && req.method !== "HEAD")) return res.sendStatus(403);
    next();
  });
  const siteConfig = async (req, res, proxied = false) => {
    const live=proxied && publicPilot?.isAvailable()===true;
    const aiVisible=live && publicCallScope && publicHistory && (!rehearsalIds || Boolean(await aiSessionUser(req)));
    const atlasStatus=aiVisible&&publicHistory.atlas
      ? await publicHistory.atlas.status().catch(()=>"unavailable") : publicHistory?.atlasFailure;
    // In testers mode only a signed-in tester is told about drafts.
    const recapsVisible=aiVisible && hostedRecaps && (features.recapDrafts==="on" ||
      recapAllowed((await aiSessionUser(req))?.id));
    return res.json({
    mode: auth ? "product" : "sample",
    ...(aiVisible ? {publicMeetingAI:true} : {}),
    ...(aiVisible && publicMeetingLive.semantic ? {semanticSearchModel:publicMeetingLive.semantic.model} : {}),
    ...(aiVisible ? {retainedVectorSearchBackend:atlasStatus==="ready"?"mongodb-atlas":"local",
      atlasVectorSearchStatus:atlasStatus||"unavailable",
      atlasVectorProbe:publicHistory.atlas?.probeStatus()||"unavailable"} : {}),
    ...(aiVisible && publicNotes ? {notesOrigin:publicNotes.notesOrigin} : {}),
    ...(recapsVisible ? {recapDraftsEnabled:true} : {}),
    ...(!proxied && inviteCalls ? { relayMode: "invite-beta" } : live ? {
      relayMode:"public-pilot", signalingOrigin:auth.origin, signalingTransport:"websocket-ticket",
    } : {}),
    ...(!proxied && callRooms ? { callLinksEnabled: true } : {}),
    ...(!proxied && localAI ? { publicMeetingAI: true, recapDraftsEnabled: true, localMeetingAI: true,
      ...(localAI.semantic ? { semanticSearchModel: localAI.semantic.model } : {}) } : {}),
    ...(!proxied && localDirectCalls && localIceDisabled ? { localIceServers: [] } : {}),
    callMode: live ? "public-pilot" : !proxied && inviteCalls ? "invite-beta" : !proxied && localDirectCalls ? "local-test" : "off",
    ...(auth && auth.mongoMode !== "staging" ? {
      signupEnabled: auth.publicSignup === true && Boolean(auth.dbPath || auth.mongoUri || authStore),
      ...(auth.secure ? { accountDeletionEnabled: auth.mongoMode === "public" && typeof authStore?.deleteAccount === "function" } : {}),
    } : {}),
    });
  };
  app.get("/videomeet/config", (req, res) => siteConfig(req, res));
  const netlifyRoutes = new Set([
    "GET /videomeet/config", "GET /auth/session", "POST /auth/login", "POST /auth/signup",
    "POST /auth/logout", "POST /auth/delete-account",
  ]);
  if (tickets) {
    netlifyRoutes.add("POST /videomeet/relay");
    netlifyRoutes.add("POST /videomeet/socket-ticket");
  }
  const publicPrep=localAI
    ? openPublicPrep({enabled:true,tenantId:"public-videomeet",ledger:localAI.history,semantic:localAI.semantic,available:()=>true},
      {sessionUser,verifiedBrowser:req=>sameOrigin(req,true),now})
    : auth?.secure && auth.mongoMode==="public" && netlifyProxy?.origin===CALL_BROWSER_ORIGIN
    ? openPublicPrep(publicMeetingPrep,{sessionUser:aiSessionUser,
      verifiedBrowser:req=>trustedProxyOrigins.get(req)===netlifyProxy.origin,now}) : null;
  if(publicPrep)netlifyRoutes.add("POST /meeting-ai/speech/retained-answer");
  const publicHistoryRoutes=publicCallScope&&openPublicHistory(publicHistory,aiSessionUser);
  if(publicNotes){
    netlifyRoutes.add("POST /meeting-ai/history-export");
    app.use(publicNotes.readRouter);
  }
  if(publicHistoryRoutes){
    netlifyRoutes.add("GET /meeting-ai/history");
    netlifyRoutes.add("POST /meeting-ai/history-revoke");
  }
  if(publicCallScope){
    netlifyRoutes.add("GET /meeting-ai/call");
    netlifyRoutes.add("POST /meeting-ai/call-consent");
    netlifyRoutes.add("POST /meeting-ai/call-speech");
    if(publicHistory)netlifyRoutes.add("POST /meeting-ai/call-keep");
  }
  if(hostedRecaps&&recapRoutes){
    netlifyRoutes.add("GET /meeting-ai/recaps");
    netlifyRoutes.add("GET /meeting-ai/recap");
    netlifyRoutes.add("POST /meeting-ai/recap-edit");
    netlifyRoutes.add("POST /meeting-ai/recap-approve");
  }
  app.use("/netlify", (req, res, next) => {
    res.set("Cache-Control", "no-store").vary("Origin");
    if (!netlifyProxy || !netlifyRoutes.has(req.method + " " + req.path)) return res.sendStatus(404);
    if (!isVerifiedNetlifyRequest(req, netlifyProxy, now)) return res.sendStatus(403);
    trustedProxyOrigins.set(req, netlifyProxy.origin);
    if(rehearsalIds && req.path.startsWith("/meeting-ai/")){
      res.set("X-VideoMeet-Rehearsal-Route","1");
      return sessionUser(req).then(user=>{
        res.set("X-VideoMeet-Rehearsal-Session",user ? (aiAccountAllowed(user.id)?"allowed":"restricted") : "missing");
        next();
      });
    }
    next();
  });
  app.get("/netlify/videomeet/config", (req, res) => siteConfig(req, res, true));
  app.use("/netlify/auth", users);
  const aiPath=localAI ? "/meeting-ai" : "/netlify/meeting-ai";
  if(publicCallScope)app.use(aiPath,openPublicCallRoutes(publicCallScope,aiSessionUser,{allowKeep:Boolean(publicHistory),
    sessionKey:localAI ? localCallSessionKey : netlifyCallSessionKey}));
  if(publicNotes)app.use(aiPath,publicNotes.router);
  if(publicHistoryRoutes)app.use(aiPath,publicHistoryRoutes);
  if(publicPrep)app.use(aiPath+"/speech/retained-answer",publicPrep);
  if(recapRoutes)app.use(aiPath,recapRoutes);
  if (tickets) {
    app.post("/netlify/videomeet/relay", async (req,res) => {
      try {
        const result=await publicPilot.checkout(await sessionUser(req),{
          consented:req.get("X-VideoMeet-Live-Consent")==="yes",
        });
        if (result.status!==200) return res.status(result.status).json({code:result.code});
        return res.json({relayConfig:result.config,expiresAt:result.expiresAt,...(result.readyAt ? {readyAt:result.readyAt}: {})});
      } catch { return res.status(503).json({code:"relay_unavailable"}); }
    });
    app.post("/netlify/videomeet/socket-ticket", async (req,res) => {
      if (req.get("X-VideoMeet-Live-Consent")!=="yes") return res.status(403).json({code:"live_consent_required"});
      if (publicPilot.isAvailable()!==true) return res.status(503).json({code:"relay_unavailable"});
      const result=await tickets.mint(req);
      if (result.status!==200) return res.status(result.status).json({code:result.code});
      return res.json({ticket:result.ticket,expiresAt:result.expiresAt});
    });
  }
  if (inviteCalls) {
    app.post("/videomeet/relay", async (req, res) => {
      if (!sameOrigin(req, true)) return res.sendStatus(403);
      const result = await relayBudget(await sessionUser(req));
      if (result.status !== 200) return res.status(result.status).json({code: result.code});
      return res.json({relayConfig: result.config, expiresAt: result.expiresAt, ...(result.readyAt ? {readyAt:result.readyAt} : {})});
    });
  }
  if (callRooms) {
    // The link ID is a secret: it is returned once to its host and never logged.
    const caller = async (req, res) => {
      if (!sameOrigin(req, true)) { res.sendStatus(403); return null; }
      const user = await sessionUser(req);
      if (!user) { res.status(401).json({ code: "sign_in_required" }); return null; }
      if (!await canSignal(user)) { res.sendStatus(403); return null; }
      return user;
    };
    app.post("/videomeet/calls", async (req, res) => {
      try {
        const user = await caller(req, res);
        if (!user) return;
        const { status, code, callId, expiresAt } = await callRooms.create(user);
        res.status(status).json(status === 201 ? { callId, expiresAt } : { code });
      } catch { res.status(503).json({ code: "calls_unavailable" }); }
    });
    app.delete("/videomeet/calls/:callId", async (req, res) => {
      try {
        const user = await caller(req, res);
        if (user) res.sendStatus(signaling.closeRoom(req.params.callId, user.id) ? 204 : 404);
      } catch { res.sendStatus(503); }
    });
  }
  app.use("/auth", users);
  if (root) {
    app.use(express.static(root, { dotfiles: "deny", index: false, redirect: false }));
    app.get(["/", "/screening", "/screening/*"], (_req, res) => {
      // Call links live in the page URL, so other sites must never see it as a referrer.
      if (callRooms) res.set("Referrer-Policy", "same-origin");
      res.set("Cache-Control", "no-cache").sendFile(join(root, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => res.send("Server is running."));
  }

  // Engine.IO middleware checks both initial handshakes and subsequent polling/upgrade.
  // Same-origin browser polling GET may omit Origin. POST and upgrades must include it.
  io.engine.use(async (req, _res, next) => {
    if (tickets && isDirectNetlifyWebSocket(req,appHost)) {
      if (io.engine.clientsCount >= 16) return next(Error("Admission required"));
      return next();
    }
    const strict = req.method !== "GET" || Boolean(req.headers.upgrade);
    if (!sameOrigin(req, strict) || !await canSignal(await sessionUser(req))) return next(Error("Admission required"));
    return next();
  });
  io.use(async (socket, next) => {
    if (tickets && isDirectNetlifyWebSocket(socket.request,appHost)) {
      const binding=await tickets.consume(socket.handshake.auth?.ticket);
      if (!binding || activeNetlifySockets.get(binding.userId)?.connected) return next(Error("Admission required"));
      socket.data.userId=binding.userId;
      directBindings.set(socket,binding);
      return next();
    }
    const user = await sessionUser(socket.request);
    if (!await canSignal(user)) return next(Error("Admission required"));
    socket.data.userId = user.id;
    socket.data.username = user.username;
    if (localAI) localBindings.set(socket, { userId: user.id, sessionKey: localCallSessionKey(socket.request) });
    return next();
  });
  io.on("connection", socket => {
    if (directBindings.has(socket)) {
      const id=socket.data.userId;
      if (activeNetlifySockets.get(id)?.connected) { socket.disconnect(true); return; }
      activeNetlifySockets.set(id,socket);
      socket.once("disconnect",()=>{ if (activeNetlifySockets.get(id)===socket) activeNetlifySockets.delete(id); });
    }
    socket.use(async (_packet,next)=>{
      if (await isEligible(socket)) return next();
      socket.disconnect(true);
    });
  });
  const signaling = registerCallSignaling(io, {
    rooms: callRooms, // userOf defaults to socket.data {userId, username}, set in io.use above.
    isEligible, now, onCallAccepted:publicCallScope?.opened, onCallClosed:publicCallScope?.closed,
    getSharedDeadline(caller, callee) {
      const from = directBindings.get(caller);
      const to = directBindings.get(callee);
      if (!from && !to) return undefined; // Existing private/local protocol has no deadline.
      if (!from || !to || typeof publicPilot?.activeLeaseExpiresAt !== "function") return null;
      const callerExpiry = publicPilot.activeLeaseExpiresAt(from.userId);
      const calleeExpiry = publicPilot.activeLeaseExpiresAt(to.userId);
      return Number.isSafeInteger(callerExpiry) && Number.isSafeInteger(calleeExpiry)
        ? Math.min(callerExpiry, calleeExpiry) : null;
    },
  });
  let sweeping = false;
  const sweep = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      await recheckSockets();
      signaling.expireRooms(); // Covers link timers delayed by a sleeping computer.
    } finally { sweeping = false; }
  }, sessionSweepMs);
  sweep.unref();
  let storeClosed = Promise.resolve();
  server.once("close", () => {
    clearInterval(sweep);
    signaling.dispose();
    storeClosed = Promise.resolve(users.close());
  });
  return { app, server, io, ...(publicCallScope && {publicCallScope}), async close() { await io.close(); await storeClosed; } };
}

