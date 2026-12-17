import express from "express";
import { createServer } from "node:http";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Server } from "socket.io";
import { authConfig, createAuthRouter } from "./auth.js";
import { isVerifiedNetlifyRequest, readNetlifyProxyConfig } from "./netlify-proxy.js";
import { CALL_BROWSER_ORIGIN, createNetlifyCallTickets, isDirectNetlifyWebSocket } from "./netlify-call-tickets.js";
import { registerCallSignaling } from "./signaling.js";
import { createMeetingAIRouter } from "./meeting-ai/router.js";
import { createRetainedDraftComposer } from "./meeting-ai/retained-draft-composer.mjs";
import { createLoopbackLiveAtlas } from "./meeting-ai/loopback-live-atlas.mjs";
import { createSpeechCitedAnswer } from "./meeting-ai/speech-cited-answer.mjs";
import { createStagingSpeechHandlers } from "./meeting-ai/staging-speech-handlers.mjs";
import { PRIVATE_AI_ORIGIN, isHostedAiPermit } from "./meeting-ai/private-staging-policy.js";

export function readVideoMeetConfig(env = process.env) {
  const auth = authConfig(env);
  if (env.VIDEOMEET_AUTH_ENABLED === "true" && (!auth || !(auth.dbPath || auth.mongoUri))) {
    throw new Error("Product mode requires a valid VideoMeet origin and an explicit persistent auth database.");
  }
  if (auth && !auth.secure && env.VIDEOMEET_ALLOW_INSECURE_LOOPBACK !== "true") {
    throw new Error("Product mode requires HTTPS; opt in explicitly to a loopback-only test.");
  }
  const base = { auth, uiDir: env.VIDEOMEET_UI_DIR || null };
  try {
    const netlifyProxy = readNetlifyProxyConfig(env, auth);
    return netlifyProxy ? { ...base, netlifyProxy } : base;
  } catch {
    // Keep the existing Render account ingress available if the optional
    // Netlify trust configuration is incomplete or invalid.
    return { ...base, netlifyProxyMisconfigured: true };
  }
}

export function createVideoMeetServer({ auth = null, uiDir = null, netlifyProxy = null } = {}, {
  now = Date.now, sessionSweepMs = 10_000, authStore, relayBudget, betaCanSignal, netlifyCallPilot, meetingAIFixture, meetingAIRank, verifiedCallConsent, meetingAIVector, fictionalNotesExporter, meetingAIHostedPermit, loopbackSpeechLedger, loopbackSpeechHybrid, loopbackLiveAtlas, loopbackEndApprovedRecap = false,
} = {}) {
  const pilot = meetingAIFixture && structuredClone(meetingAIFixture);
  const hostedAI = isHostedAiPermit(meetingAIHostedPermit);
  if (meetingAIHostedPermit && (!hostedAI || !pilot || auth?.origin !== PRIVATE_AI_ORIGIN ||
      !auth.secure || !auth.dbPath || auth.mongoUri || auth.publicSignup || netlifyProxy || netlifyCallPilot ||
      relayBudget || betaCanSignal || verifiedCallConsent || fictionalNotesExporter)) {
    throw new Error("Meeting AI hosted review is isolated to the dedicated private staging service.");
  }
  if (netlifyCallPilot && (pilot || verifiedCallConsent)) throw new Error("Public calling cannot enable fictional Meeting AI.");
  if(meetingAIVector && !pilot) throw new Error("Vector test adapter requires fictional local meetings.");
  if (!hostedAI && (pilot || verifiedCallConsent) && (!auth?.dbPath || auth.secure || !["127.0.0.1","[::1]","localhost"].includes(new URL(auth.origin).hostname))) {
    throw new Error("Meeting AI fixtures require local authenticated test mode.");
  }
  if (fictionalNotesExporter !== undefined && (!pilot || typeof fictionalNotesExporter !== "function")) {
    throw new Error("Notes rehearsal requires a local fictional Meeting AI fixture.");
  }
  if (loopbackLiveAtlas !== undefined && (!loopbackSpeechLedger || loopbackSpeechHybrid !== undefined)) {
    throw new Error("Live Atlas requires isolated loopback and a single candidate adapter.");
  }
  if (loopbackSpeechHybrid !== undefined && !loopbackSpeechLedger) throw new Error("Speech hybrid adapter requires isolated rehearsal.");
  if (loopbackSpeechLedger !== undefined && (
    !auth?.dbPath || auth.secure || auth.mongoUri || new URL(auth.origin).hostname !== "127.0.0.1" ||
    netlifyProxy || netlifyCallPilot || relayBudget || betaCanSignal || hostedAI || pilot ||
    typeof verifiedCallConsent?.resolveFictionalBrowserScope !== "function" ||
    typeof verifiedCallConsent?.fictionalControl !== "function" ||
    typeof verifiedCallConsent?.readFictionalCaptionFeed !== "function" ||
    typeof verifiedCallConsent?.allowFictionalRecap !== "function" ||
    typeof verifiedCallConsent?.readLatestFictionalRecap !== "function" ||
    typeof verifiedCallConsent?.withLatestFictionalRecap !== "function" ||
    typeof verifiedCallConsent?.withdrawLatestFictionalRecap !== "function"
  )) {
    throw new Error("Speech rehearsal requires isolated loopback authentication and verified fictional signaling.");
  }
  if (loopbackEndApprovedRecap !== false && (
    loopbackEndApprovedRecap !== true || !loopbackSpeechLedger ||
    typeof verifiedCallConsent?.finishFictionalRecap !== "function"
  )) throw new Error("Intentional recap sealing requires isolated fictional speech review.");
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
  const io = new Server(server, { serveClient: false, ...(netlifyCallPilot ? {connectTimeout:5000} : {}), maxHttpBufferSize: 64 * 1024 });
  const directBindings = new WeakMap();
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

  app.get("/healthz", (_req, res) => res.json({ ok: true }));
  app.use(["/auth", "/videomeet"], (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (auth && !sameOrigin(req)) return res.sendStatus(403);
    next();
  });
  const siteConfig = (_req, res, proxied = false) => {
    const live=proxied && publicPilot?.isAvailable()===true;
    return res.json({
    mode: auth ? "product" : "sample",
    ...(!proxied && inviteCalls ? { relayMode: "invite-beta" } : live ? {
      relayMode:"public-pilot", signalingOrigin:auth.origin, signalingTransport:"websocket-ticket",
    } : {}),
    callMode: live ? "public-pilot" : !proxied && inviteCalls ? "invite-beta" : !proxied && localDirectCalls ? "local-test" : "off",
    ...(!proxied && pilot ? { meetingAI: { enabled: true, mode: "fictional", ...(hostedAI ? { deployment: "private-staging" } : {}) } } : {}),
    ...(auth?.secure && auth.mongoMode !== "staging" ? {
      signupEnabled: auth.publicSignup === true && Boolean(auth.dbPath || auth.mongoUri || authStore),
      accountDeletionEnabled: auth.mongoMode === "public" && typeof authStore?.deleteAccount === "function",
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
  app.use("/netlify", (req, res, next) => {
    res.set("Cache-Control", "no-store").vary("Origin");
    if (!netlifyProxy || !netlifyRoutes.has(req.method + " " + req.path)) return res.sendStatus(404);
    if (!isVerifiedNetlifyRequest(req, netlifyProxy, now)) return res.sendStatus(403);
    trustedProxyOrigins.set(req, netlifyProxy.origin);
    next();
  });
  app.get("/netlify/videomeet/config", (req, res) => siteConfig(req, res, true));
  app.use("/netlify/auth", users);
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
  const meetingAI = createMeetingAIRouter({ fixture: pilot, dbPath: pilot ? auth.dbPath + ".meeting-ai" : null, rank: meetingAIRank, vectorAdapter: meetingAIVector, fictionalNotesExporter, hostedPermit: hostedAI ? meetingAIHostedPermit : null, sessionUser, sameOrigin });
  app.use("/auth/meeting-ai", meetingAI);
  if (loopbackSpeechLedger !== undefined) {
    const isLocalOrigin = (req, strict) =>
      req.socket.remoteAddress === "127.0.0.1" && sameOrigin(req, strict);
    const liveHybrid = loopbackLiveAtlas !== undefined
      ? createLoopbackLiveAtlas({...loopbackLiveAtlas, ledger:loopbackSpeechLedger})
      : loopbackSpeechHybrid;
    const speech = createStagingSpeechHandlers({
      enabled: true, fictionalOnly: true, sameOrigin: isLocalOrigin, sessionUser,
      resolveCurrent: verifiedCallConsent.resolveFictionalBrowserScope, ledger: loopbackSpeechLedger, hybrid: liveHybrid,
    });
    const requireLocalOrigin = (req, res, next) => {
      res.set("Cache-Control", "no-store");
      return isLocalOrigin(req, true) ? next() : res.status(403).json({code:"forbidden"});
    };
    const parseSpeech = express.json({ limit: "8kb" });
    const control = change => async (req, res) => {
      try {
        const user = await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        const body = req.body;
        if (!body || typeof body !== "object" || Array.isArray(body) ||
            Object.keys(body).length !== (change ? 3 : 0) ||
            (change && (typeof body.roomId !== "string" || typeof body.epoch !== "string" ||
              typeof body.granted !== "boolean"))) return res.status(400).json({code:"invalid_input"});
        const state = await verifiedCallConsent.fictionalControl({
          accountId:user.id, ...(change && {expected:{roomId:body.roomId,epoch:body.epoch},granted:body.granted}),
        });
        if (!state) return res.status(404).json({code:"speech_unavailable"});
        const {roomId,epoch,granted,consented,fictional}=state;
        return res.json({roomId,epoch,granted,consented,fictional});
      } catch {
        return res.status(503).json({code:"speech_unavailable"});
      }
    };
    app.post("/meeting-ai/speech/recap-consent", requireLocalOrigin, parseSpeech, async (req, res) => {
      try {
        const user = await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        const b = req.body;
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length !== 3 ||
            typeof b.roomId !== "string" || typeof b.epoch !== "string" || b.approveRetention !== true) {
          return res.status(400).json({code:"invalid_input"});
        }
        const ok = await verifiedCallConsent.allowFictionalRecap({
          accountId:user.id,roomId:b.roomId,epoch:b.epoch,
        });
        return ok ? res.json({approved:true,retentionHours:24}) : res.status(404).json({code:"speech_unavailable"});
      } catch {
        return res.status(503).json({code:"speech_unavailable"});
      }
    });
    const retainedRecap = withdraw => async (req,res) => {
      try {
        const user = await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        const b = req.body;
        const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
        if (!b || typeof b !== "object" || Array.isArray(b) || Object.keys(b).length !== (withdraw ? 3 : 0) ||
            (withdraw && (!id(b.roomId) || !id(b.epoch) || !Number.isSafeInteger(b.revision) || b.revision < 0))) {
          return res.status(400).json({code:"invalid_input"});
        }
        const result = withdraw
          ? await verifiedCallConsent.withdrawLatestFictionalRecap(user.id, b)
          : await verifiedCallConsent.readLatestFictionalRecap(user.id);
        if (!result) return res.status(404).json({code:"speech_unavailable"});
        return res.json(withdraw ? {withdrawn:true} : result);
      } catch {
        return res.status(503).json({code:"speech_unavailable"});
      }
    };
    app.post("/meeting-ai/speech/recap", requireLocalOrigin, parseSpeech, retainedRecap(false));
    app.post("/meeting-ai/speech/recap-withdraw", requireLocalOrigin, parseSpeech, retainedRecap(true));
    const answerRetained = createSpeechCitedAnswer(loopbackSpeechLedger, {
      finalized:true, hybrid:loopbackSpeechHybrid,
    });
    app.post("/meeting-ai/speech/retained-answer", requireLocalOrigin, parseSpeech, async (req,res) => {
      try {
        const user = await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        const b = req.body;
        const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
        const expected = b && ["roomId","epoch","revision"].some(key => Object.hasOwn(b,key));
        if (!b || typeof b !== "object" || Array.isArray(b) ||
            Object.keys(b).length !== (expected ? 4 : 1) ||
            typeof b.question !== "string" || !b.question.trim() || b.question.length > 250 ||
            (expected && (!id(b.roomId) || !id(b.epoch) || !Number.isSafeInteger(b.revision) || b.revision < 0))) {
          return res.status(400).json({code:"invalid_input"});
        }
        const answer = await verifiedCallConsent.withLatestFictionalRecap(
          user.id, (principal, refs) => answerRetained(principal, refs, b.question), expected ? b : null,
        );
        return answer ? res.json(answer) : res.status(404).json({code:"speech_unavailable"});
      } catch {
        return res.status(503).json({code:"speech_unavailable"});
      }
    });
    const draftRetained = createRetainedDraftComposer(loopbackSpeechLedger);
    app.post("/meeting-ai/speech/retained-draft", requireLocalOrigin, parseSpeech, async (req,res) => {
      try {
        const user = await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        const b = req.body;
        const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
        if (!b || typeof b !== "object" || Array.isArray(b) ||
            !["brief","recap"].includes(b.kind) || Object.keys(b).length !== (b.kind === "recap" ? 4 : 1) ||
            (b.kind === "recap" && (!id(b.roomId) || !id(b.epoch) || !Number.isSafeInteger(b.revision) || b.revision < 0))) {
          return res.status(400).json({code:"invalid_input"});
        }
        const draft = await verifiedCallConsent.withLatestFictionalRecap(
          user.id, (principal, refs) => draftRetained(principal, refs, b.kind), b.kind === "recap" ? b : null,
        );
        return draft ? res.json(draft) : res.status(404).json({code:"speech_unavailable"});
      } catch {
        return res.status(503).json({code:"speech_unavailable"});
      }
    });
    app.post("/meeting-ai/speech/capability", requireLocalOrigin, parseSpeech, async (req,res) => {
      try {
        const user = await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) || Object.keys(req.body).length) {
          return res.status(400).json({code:"invalid_input"});
        }
        const live = await verifiedCallConsent.fictionalControl({accountId:user.id});
        const retained = await verifiedCallConsent.withLatestFictionalRecap(user.id, (_principal, refs) => ({
          roomId:refs.roomId, epoch:refs.epoch, revision:refs.revision,
        }));
        const during = live?.consented && live.callId && Number.isSafeInteger(live.revision) ? {
          callId:live.callId, roomId:live.roomId, epoch:live.epoch, revision:live.revision,
        } : null;
        const caption = live?.callId ? {callId:live.callId,roomId:live.roomId,epoch:live.epoch,
          granted:live.granted===true,consented:live.consented===true,askedByOther:live.askedByOther===true} : null;
        return res.json({mode:"fictional-review",accountId:user.id,caption,during,retained:retained ?? null});
      } catch {
        return res.status(503).json({code:"speech_unavailable"});
      }
    });
    app.post("/meeting-ai/speech/caption-lease", requireLocalOrigin, parseSpeech, async (req,res) => {
      try {
        const user=await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        const body=req.body;
        const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
        if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 3 ||
            !id(body.callId) || !id(body.roomId) || !id(body.epoch)) return res.status(400).json({code:"invalid_input"});
        const live=await verifiedCallConsent.fictionalControl({accountId:user.id});
        if (!live?.consented || !live.granted || live.callId !== body.callId ||
            live.roomId !== body.roomId || live.epoch !== body.epoch) return res.status(404).json({code:"speech_unavailable"});
        const expiresAt=Math.min(now()+3500,live.callExpiresAt ?? Infinity);
        if (expiresAt<=now()) return res.status(404).json({code:"speech_unavailable"});
        return res.json({callId:live.callId,roomId:live.roomId,epoch:live.epoch,granted:true,allParticipants:true,expiresAt});
      } catch { return res.status(503).json({code:"speech_unavailable"}); }
    });
    app.post("/meeting-ai/speech/caption-feed", requireLocalOrigin, parseSpeech, async (req,res) => {
      try {
        const user=await sessionUser(req);
        if (!user) return res.status(401).json({code:"authentication_required"});
        const body=req.body;
        const id=value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
        if (!body || typeof body!=="object" || Array.isArray(body) || Object.keys(body).length!==4 ||
            !id(body.callId) || !id(body.roomId) || !id(body.epoch) ||
            !Number.isSafeInteger(body.revision) || body.revision<0) return res.status(400).json({code:"invalid_input"});
        const snapshot=await verifiedCallConsent.readFictionalCaptionFeed({accountId:user.id,...body});
        return snapshot ? res.json(snapshot) : res.status(404).json({code:"speech_unavailable"});
      } catch { return res.status(503).json({code:"speech_unavailable"}); }
    });
    app.post("/meeting-ai/speech/scope", requireLocalOrigin, parseSpeech, control(false));
    app.post("/meeting-ai/speech/consent", requireLocalOrigin, parseSpeech, control(true));
    app.post("/meeting-ai/speech/segments", requireLocalOrigin, parseSpeech, speech.append);
    app.post("/meeting-ai/speech/revision", requireLocalOrigin, parseSpeech, speech.read);
    app.post("/meeting-ai/speech/answer", requireLocalOrigin, parseSpeech, speech.answer);
  }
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
  registerCallSignaling(io, {
    isEligible, now, verifiedCallConsent,
    endApprovedReviewRecap: loopbackEndApprovedRecap ? call=>verifiedCallConsent.finishFictionalRecap(call) : undefined,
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
    try { await recheckSockets(); } finally { sweeping = false; }
  }, sessionSweepMs);
  sweep.unref();
  let storeClosed = Promise.resolve();
  server.once("close", () => {
    clearInterval(sweep);
    storeClosed = Promise.all([users.close(),meetingAI.close()]);
  });
  return { app, server, io, async close() { await io.close(); await storeClosed; } };
}
