// Extractive recap drafts built ONLY from lines that both people confirmed and both
// approved keeping (the rows in public-reviewed-history). No LLM, nothing invented:
// every item is a sentence quoted from a consented line.
//
// Each participant has a private draft. Nothing is shareable until its owner approves
// it, and any edit returns it to "draft". Every operation re-reads the kept lines; if
// they are revoked or expired the drafts of BOTH people are deleted.
//
// `collection` needs: findOne, insertOne, updateOne, deleteOne, deleteMany, createIndex
// (a Mongo collection or createMemoryCollection()).

const DAY = 86400000;
export const GENERATOR = "extractive-v1";
const SAFE_ID = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const stamp = v => Number.isSafeInteger(v) && v > 0;
const draftKey = (tenant, account, room) => JSON.stringify([tenant, account, room]);

export const LIMITS = Object.freeze({ summary: 2000, itemText: 500, items: 12, generatedItems: 8, itemChars: 200 });

const DECISION = /\b(agree(?:d|s)?|decid(?:e|ed|es|ing)|decision|settled|chose|chosen|go(?:ing)? with)\b/i;
const COMMITMENT = /\b(i'll|i will|we'll|we will|will|let's|need(?:s)? to|must|should|follow up|deadline|by (?:mon|tue|wed|thu|fri|sat|sun)\w*|tomorrow|next week|send|to-?do)\b/i;
const QUESTION = /\?\s*$/;

const sentences = text => text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/).filter(Boolean);
const clip = s => {
  if (s.length <= LIMITS.itemChars) return s;
  const cut = s.slice(0, LIMITS.itemChars - 1);
  const at = cut.lastIndexOf(" ");
  return (at > 100 ? cut.slice(0, at) : cut).trimEnd() + "\u2026";
};
const kindOf = s => (DECISION.test(s) ? "decision" : COMMITMENT.test(s) ? "commitment" : QUESTION.test(s) ? "question" : null);

// Pure and deterministic. segments: [{segmentId, speakerId, text}] in call order.
export function extractItems(segments) {
  const found = [];
  for (const seg of segments) {
    for (const s of sentences(seg.text)) {
      const kind = kindOf(s);
      if (kind) { found.push({ kind, text: clip(s), segmentId: seg.segmentId }); break; }
    }
  }
  let picked = found.slice(0, LIMITS.generatedItems);
  if (!picked.length) {
    picked = segments.slice(0, 3).map(seg => ({ kind: "highlight", text: clip(sentences(seg.text)[0] ?? seg.text.trim()), segmentId: seg.segmentId }));
  }
  return picked.map((it, i) => ({
    id: "i" + (i + 1), kind: it.kind, text: it.text, generatedText: it.text, selected: true, sourceSegmentIds: [it.segmentId]
  }));
}

// No calendar date here: a server cannot know the reader's timezone. The view carries `callAt` (ms) instead
// and the app formats it in the reader's local time.
export function buildSummary(count) {
  return `${count} confirmed ${count === 1 ? "line" : "lines"} from your call. ` +
    "Built from lines you both confirmed. Check it before approving.";
}

// `insertDraft` lets a shared database tie the insert to the kept lines still existing; it
// returns null when they no longer do.
export function createRecapDrafts({ history, collection, tenantId = "public-videomeet", now = Date.now, retentionMs = DAY,
  insertDraft = draft => collection.insertOne(draft) } = {}) {
  if (!history || !["locateRecentReviewedMeetings", "readFinalizedSpeech"].every(k => typeof history[k] === "function") ||
    !["findOne", "insertOne", "updateOne", "deleteOne", "deleteMany", "createIndex"].every(k => typeof collection?.[k] === "function") ||
    typeof now !== "function" || typeof insertDraft !== "function" || !SAFE_ID(tenantId)) throw TypeError("Recap drafts are not ready");

  const actorOk = a => a?.tenantId === tenantId && SAFE_ID(a.accountId);
  const scopeOk = s => SAFE_ID(s?.roomId) && SAFE_ID(s.epoch);
  const purgeRoom = roomId => collection.deleteMany({ tenantId, roomId });

  async function ensureIndexes() {
    await collection.createIndex({ purgeAt: 1 }, { name: "public_recap_drafts_expiry_v1", expireAfterSeconds: 0 });
    await collection.createIndex({ tenantId: 1, roomId: 1 }, { name: "public_recap_drafts_room_v1" });
  }

  function view(draft, lines, actor) {
    const bySegment = new Map(lines.segments.map(s => [s.segmentId, s]));
    const speakerOf = s => (s.speakerId === actor.accountId ? "you" : "other");
    const cited = new Set(draft.items.flatMap(i => i.sourceSegmentIds));
    const out = {
      roomId: draft.roomId, epoch: draft.epoch, revision: draft.revision, version: draft.version, state: draft.state,
      summary: draft.summary,
      items: draft.items.map(i => ({
        id: i.id, kind: i.kind, text: i.text, selected: i.selected, edited: i.text !== i.generatedText,
        sourceSegmentIds: [...i.sourceSegmentIds],
        speaker: bySegment.has(i.sourceSegmentIds[0]) ? speakerOf(bySegment.get(i.sourceSegmentIds[0])) : "other"
      })),
      sources: lines.segments.filter(s => cited.has(s.segmentId)).map(s => ({ segmentId: s.segmentId, text: s.text, speaker: speakerOf(s) })),
      generator: draft.generator, expiresAt: draft.expiresAt
    };
    if (stamp(draft.callAt)) out.callAt = draft.callAt;
    if (draft.state === "approved" && stamp(draft.approvedAt)) out.approvedAt = draft.approvedAt;
    return out;
  }

  // Loads (creating lazily) the actor's draft after re-verifying the kept lines.
  // Returns {draft, lines} or null (not found / not a participant / lines gone).
  async function load(actor, scope) {
    if (!actorOk(actor) || !scopeOk(scope) || !stamp(now())) return null;
    const _id = draftKey(tenantId, actor.accountId, scope.roomId);
    let draft = await collection.findOne({ _id, tenantId, accountId: actor.accountId });
    if (draft) {
      if (draft.epoch !== scope.epoch) return null;
      if (!stamp(draft.expiresAt) || draft.expiresAt <= now()) { await purgeRoom(scope.roomId); return null; }
      const lines = await history.readFinalizedSpeech(actor, { roomId: draft.roomId, epoch: draft.epoch, revision: draft.revision });
      if (!lines || lines.epoch !== draft.epoch || lines.revision !== draft.revision) { await purgeRoom(scope.roomId); return null; }
      return { draft, lines };
    }
    const refs = await history.locateRecentReviewedMeetings(actor, 6);
    const ref = refs.find(r => r.roomId === scope.roomId && r.epoch === scope.epoch);
    if (!ref) return null;
    const lines = await history.readFinalizedSpeech(actor, ref);
    if (!lines || !stamp(lines.expiresAt) || lines.expiresAt <= now() || !lines.segments?.length) return null;
    const items = extractItems(lines.segments);
    const t = now();
    draft = {
      _id, tenantId, accountId: actor.accountId, roomId: lines.roomId, epoch: lines.epoch, revision: lines.revision,
      version: 1, state: "draft", summary: buildSummary(lines.segments.length), callAt: lines.expiresAt - retentionMs,
      items, generator: GENERATOR, createdAt: t, updatedAt: t, expiresAt: lines.expiresAt, purgeAt: new Date(lines.expiresAt)
    };
    try {
      const r = await insertDraft(draft);
      if (r?.acknowledged !== true) return null;
    } catch (error) {
      if (error?.code !== 11000) throw Error("Recap drafts unavailable");
      draft = await collection.findOne({ _id, tenantId, accountId: actor.accountId });
      if (!draft || draft.epoch !== lines.epoch) return null;
    }
    // The lines can be removed while the insert is in flight; a draft must not outlive them.
    const kept = await history.readFinalizedSpeech(actor, ref);
    if (!kept || kept.epoch !== lines.epoch || kept.revision !== lines.revision) { await purgeRoom(scope.roomId); return null; }
    return { draft, lines };
  }

  // The actor's kept meetings, newest first, for Home, Meetings and Follow-ups. Reading the list never
  // creates, changes or deletes a draft. Follow-ups come only from the actor's own approved draft.
  async function list(actor) {
    if (!actorOk(actor) || !stamp(now())) return null;
    const refs = await history.locateRecentReviewedMeetings(actor, 6);
    const rows = await Promise.all(refs.map(async ref => {
      const lines = await history.readFinalizedSpeech(actor, ref);
      if (!lines?.segments?.length || !stamp(lines.expiresAt) || lines.expiresAt <= now()) return null;
      const draft = await collection.findOne({ _id: draftKey(tenantId, actor.accountId, lines.roomId), tenantId, accountId: actor.accountId });
      const approved = draft?.state === "approved" && draft.epoch === lines.epoch && draft.revision === lines.revision;
      return {
        roomId: lines.roomId, epoch: lines.epoch, callAt: lines.expiresAt - retentionMs, expiresAt: lines.expiresAt,
        lineCount: lines.segments.length, state: approved ? "approved" : "draft",
        followUps: approved ? draft.items.filter(i => i.selected && i.kind === "commitment").map(({ id, text }) => ({ id, text })) : []
      };
    }));
    return rows.filter(Boolean);
  }

  async function get(actor, scope) {
    const loaded = await load(actor, scope);
    return loaded ? view(loaded.draft, loaded.lines, actor) : null;
  }

  const validEdit = (draft, body) => {
    if (typeof body.summary !== "string") return false;
    const summary = body.summary.trim();
    if (!summary || summary.length > LIMITS.summary) return false;
    if (!Array.isArray(body.items) || body.items.length !== draft.items.length || body.items.length > LIMITS.items) return false;
    const seen = new Set();
    const byId = new Map();
    for (const it of body.items) {
      if (!it || typeof it !== "object" || Array.isArray(it) || Object.keys(it).sort().join(",") !== "id,selected,text") return false;
      if (typeof it.id !== "string" || seen.has(it.id) || !draft.items.some(d => d.id === it.id)) return false;
      if (typeof it.selected !== "boolean" || typeof it.text !== "string") return false;
      const text = it.text.trim();
      if (!text || text.length > LIMITS.itemText) return false;
      seen.add(it.id);
      byId.set(it.id, { text, selected: it.selected });
    }
    return { summary, byId };
  };

  // Returns view | {conflict:true} | {invalid:true} | null (not found)
  async function edit(actor, body) {
    if (!body || !scopeOk(body) || !Number.isSafeInteger(body.version)) return { invalid: true };
    const loaded = await load(actor, body);
    if (!loaded) return null;
    const { draft, lines } = loaded;
    if (draft.version !== body.version) return { conflict: true };
    const ok = validEdit(draft, body);
    if (!ok) return { invalid: true };
    const items = draft.items.map(i => ({ ...i, ...ok.byId.get(i.id) }));
    const next = { summary: ok.summary, items, version: draft.version + 1, state: "draft", updatedAt: now() };
    const r = await collection.updateOne({ _id: draft._id, accountId: actor.accountId, version: draft.version },
      { $set: next, $unset: { approvedAt: "" } });
    if (r?.acknowledged !== true || r.matchedCount !== 1) return { conflict: true };
    return view({ ...draft, ...next, approvedAt: undefined }, lines, actor);
  }

  // Explicit human action. Needs the current version, a summary and >=1 selected item.
  async function approve(actor, body) {
    if (!body || !scopeOk(body) || !Number.isSafeInteger(body.version)) return { invalid: true };
    const loaded = await load(actor, body);
    if (!loaded) return null;
    const { draft, lines } = loaded;
    if (draft.state === "approved" && draft.version === body.version) return view(draft, lines, actor); // idempotent
    if (draft.version !== body.version || draft.state !== "draft") return { conflict: true };
    if (!draft.summary.trim() || !draft.items.some(i => i.selected)) return { invalid: true };
    const next = { state: "approved", approvedAt: now(), version: draft.version + 1, updatedAt: now() };
    const r = await collection.updateOne({ _id: draft._id, accountId: actor.accountId, version: draft.version, state: "draft" }, { $set: next });
    if (r?.acknowledged !== true || r.matchedCount !== 1) return { conflict: true };
    return view({ ...draft, ...next }, lines, actor);
  }

  // The ONLY way for other code (e.g. a future export) to obtain recap content to share:
  // returns the owner's view only when approved AND the lines still exist, else null.
  async function readApprovedForShare(actor, scope) {
    const loaded = await load(actor, scope);
    if (!loaded || loaded.draft.state !== "approved") return null;
    const v = view(loaded.draft, loaded.lines, actor);
    return { ...v, items: v.items.filter(i => i.selected) };
  }

  // Wrap a reviewed-history so a successful revoke also deletes both people's drafts.
  function guardHistory(base) {
    return Object.freeze({
      ...base,
      revoke: async (actor, scope) => {
        const ok = await base.revoke(actor, scope);
        if (ok) await purgeRoom(scope.roomId);
        return ok;
      }
    });
  }

  return Object.freeze({ ensureIndexes, list, get, edit, approve, readApprovedForShare, purgeRoom, guardHistory });
}
