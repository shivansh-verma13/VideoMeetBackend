import express from "express";

// Mount at "/meeting-ai" (local mode) or "/netlify/meeting-ai" (pilot), next to the
// other meeting-ai routers. Routes: GET /recaps, GET /recap, POST /recap-edit, POST /recap-approve.
//
// Auth matches the sibling routers: a signed-in session is required (401 otherwise)
// and responses are no-store. Same-origin enforcement is done by the server-wide
// middleware that already guards "/meeting-ai"; for defence in depth pass
// `sameOrigin(req)=>boolean` and any request that fails it gets 403.
// `allowed(accountId)=>boolean` hides every route (404) from other accounts, and
// `writesPerMinute` limits each account's POSTs, counted in memory.
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isUuid = v => typeof v === "string" && uuid.test(v);

export function openRecapRoutes(recaps, sessionUser, { sameOrigin, allowed, writesPerMinute, now = Date.now } = {}) {
  if (!recaps || !["list", "get", "edit", "approve"].every(k => typeof recaps[k] === "function") || typeof sessionUser !== "function") return null;
  const router = express.Router();
  const tenantId = "public-videomeet";
  const writes = new Map();
  const overLimit = accountId => {
    const at = now();
    if (writes.size >= 1000) for (const [id, w] of writes) if (w.until <= at) writes.delete(id);
    let window = writes.get(accountId);
    if (!window || window.until <= at) writes.set(accountId, window = { until: at + 60_000, count: 0 });
    return ++window.count > writesPerMinute;
  };

  const guard = async (req, res, next) => {
    res.set("Cache-Control", "no-store");
    try {
      if (typeof sameOrigin === "function" && !sameOrigin(req)) return res.sendStatus(403);
      const u = await sessionUser(req);
      if (!u?.id) return res.sendStatus(401);
      if (typeof allowed === "function" && !allowed(u.id)) return res.sendStatus(404);
      if (writesPerMinute && req.method === "POST" && overLimit(u.id)) return res.sendStatus(429);
      res.locals.recapActor = { tenantId, accountId: u.id };
      next();
    } catch { res.sendStatus(503); }
  };
  const json = [(req, res, next) => (req.is("application/json") ? next() : res.sendStatus(415)), express.json({ limit: "16kb", strict: true })];
  const send = (res, result) => {
    if (!result) return res.sendStatus(404);
    if (result.conflict) return res.sendStatus(409);
    if (result.invalid) return res.sendStatus(400);
    return res.json(result);
  };
  const exact = (b, keys) => b && typeof b === "object" && !Array.isArray(b) && Object.keys(b).sort().join(",") === keys;

  router.get("/recaps", guard, async (req, res) => {
    if (Object.keys(req.query).length) return res.sendStatus(400);
    try {
      const meetings = await recaps.list(res.locals.recapActor);
      return meetings ? res.json({ meetings }) : res.sendStatus(404);
    } catch { return res.sendStatus(503); }
  });
  router.get("/recap", guard, async (req, res) => {
    const q = req.query;
    if (!exact(q, "epoch,roomId") || !isUuid(q.roomId) || !isUuid(q.epoch)) return res.sendStatus(400);
    try { return send(res, await recaps.get(res.locals.recapActor, { roomId: q.roomId, epoch: q.epoch })); }
    catch { return res.sendStatus(503); }
  });
  router.post("/recap-edit", guard, ...json, async (req, res) => {
    const b = req.body;
    if (!exact(b, "epoch,items,roomId,summary,version") || !isUuid(b.roomId) || !isUuid(b.epoch) ||
      !Number.isSafeInteger(b.version) || b.version < 1 || typeof b.summary !== "string" || !Array.isArray(b.items)) return res.sendStatus(400);
    try { return send(res, await recaps.edit(res.locals.recapActor, b)); }
    catch { return res.sendStatus(503); }
  });
  router.post("/recap-approve", guard, ...json, async (req, res) => {
    const b = req.body;
    if (!exact(b, "epoch,roomId,version") || !isUuid(b.roomId) || !isUuid(b.epoch) || !Number.isSafeInteger(b.version) || b.version < 1) return res.sendStatus(400);
    try { return send(res, await recaps.approve(res.locals.recapActor, b)); }
    catch { return res.sendStatus(503); }
  });
  router.use((error, _req, res, _next) => res.sendStatus(error.status === 413 ? 413 : 400));
  return router;
}
