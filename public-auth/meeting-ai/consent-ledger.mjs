import { createHash, randomUUID } from "node:crypto";

const textDigest = value => createHash("sha256").update(value).digest("hex");
const id = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const key = (tenantId, roomId) => JSON.stringify([tenantId, roomId]);
const recordingAllowed = s => s.active && s.roster.length > 0 &&
  s.roster.every(account => s.granted.includes(account));

// The collection is authoritative. Only the verified signaling service may call
// setRoom. HTTP handlers can call setConsent only with their session principal.
// A server-generated roomId must denote a single call, not be reused on redial.
export function createConsentLedger(collection, { now = Date.now, reviewCorrections = false, requireSpeakerReview = false, retentionDeadline = Infinity } = {}) {
  if (retentionDeadline!==Infinity && !Number.isSafeInteger(retentionDeadline)) throw new TypeError("Invalid retention deadline");
  const reviewEnabled = reviewCorrections || requireSpeakerReview;
  function evidence(snapshot, includeProvisional = false) {
    return snapshot.segments
      .filter(s => includeProvisional || !snapshot.requireSpeakerReview ||
        Number.isSafeInteger(s.reviewedInRevision))
      .map(({ originalDigest, ...segment }) => segment);
  }
  async function setRoom({ tenantId, roomId, roster, rosterSequence }) {
    if (!id(tenantId) || !id(roomId) || !Array.isArray(roster) || roster.length > 30 ||
      !Number.isSafeInteger(rosterSequence) || rosterSequence < 0 || !roster.every(id) || new Set(roster).size !== roster.length) throw Error("invalid_roster");
    const _id = key(tenantId, roomId);
    const members = [...roster].sort();
    for (let i = 0; i < 8; i++) {
      const old = await collection.findOne({ _id });
      if (old && !old.active) return null;
      const same = old && JSON.stringify(old.roster) === JSON.stringify(members);
      if (old && Number.isSafeInteger(old.rosterSequence) && rosterSequence <= old.rosterSequence) {
        return rosterSequence === old.rosterSequence && same ? old.epoch : null;
      }
      const next = same && Number.isSafeInteger(old.rosterSequence)
        ? { ...old, rosterSequence, version: old.version + 1 }
        : { _id, tenantId, roomId, rosterSequence, roster: members, active: members.length > 0,
            epoch: randomUUID(), granted: [], version: (old?.version ?? -1) + 1 };
      if (!old) {
        try { await collection.insertOne(next); return next.active ? next.epoch : null; }
        catch (e) { if (e?.code !== 11000) throw e; }
      } else {
        const result = await collection.replaceOne({ _id, version: old.version }, next);
        if (result.modifiedCount === 1) return next.active ? next.epoch : null;
      }
    }
    throw Error("consent_contention");
  }

  async function setConsent(principal, { roomId, epoch, granted }) {
    if (!id(principal?.tenantId) || !id(principal?.accountId) || !id(roomId) ||
      !id(epoch) || typeof granted !== "boolean") return false;
    const _id = key(principal.tenantId, roomId);
    for (let i = 0; i < 8; i++) {
      const old = await collection.findOne({ _id });
      if (!old?.active || old.epoch !== epoch || !old.roster.includes(principal.accountId)) return false;
      if (granted && old.granted.includes(principal.accountId)) return true;
      // Revocation invalidates even the old writer's epoch and clears all votes.
      // Re-enabling requires fresh consent from the entire roster.
      const next = { ...old, version: old.version + 1,
        epoch: granted ? old.epoch : randomUUID(),
        granted: granted ? [...old.granted, principal.accountId] : [],
        ...(!granted ? { snapshot: null, recapGrants: [] } : {}) };
      if ((await collection.replaceOne({ _id, version: old.version }, next)).modifiedCount === 1) return true;
    }
    throw Error("consent_contention");
  }

  async function authorize(principal, { roomId, epoch }) {
    if (!id(principal?.tenantId) || !id(principal?.accountId) || !id(roomId) || !id(epoch)) return false;
    const state = await collection.findOne({ _id: key(principal.tenantId, roomId) });
    return !!state && state.epoch === epoch && state.roster.includes(principal.accountId) &&
      recordingAllowed(state);
  }
  async function readConsent(principal, roomId) {
    if (!id(principal?.tenantId) || !id(principal?.accountId) || !id(roomId)) return null;
    const state = await collection.findOne({ _id: key(principal.tenantId, roomId) });
    if (!state?.active || !state.roster.includes(principal.accountId)) return null;
    const consented = recordingAllowed(state);
    return { epoch: state.epoch, granted: state.granted.includes(principal.accountId), consented,
      askedByOther: state.roster.some(accountId=>accountId!==principal.accountId && state.granted.includes(accountId)),
      ...(consented && state.snapshot?.kind === "speech" ? { revision: state.snapshot.revision } : {}) };
  }
  // Both consent and the transcript snapshot use the same atomic version check.
  // Only the authenticated, consent-aware transcript pipeline may call ingest.
  const canRead = (state, principal, epoch) => !!state && state.epoch === epoch &&
    state.roster.includes(principal.accountId) && recordingAllowed(state);
  const validRequest = (principal, roomId, epoch, revision) => id(principal?.tenantId) &&
    id(principal?.accountId) && id(roomId) && id(epoch) && Number.isSafeInteger(revision) && revision >= 0;

  async function ingest(principal, { roomId, epoch, revision, segments }) {
    if (!validRequest(principal, roomId, epoch, revision) || !Array.isArray(segments) ||
        !segments.length || segments.length > 80) return false;
    const seen = new Set(), exact = [];
    for (const segment of segments) {
      const { segmentId, text, startMs, endMs } = segment ?? {};
      if (!id(segmentId) || seen.has(segmentId) || typeof text !== "string" || !text.trim() ||
          text.length > 1000 || !Number.isSafeInteger(startMs) || startMs < 0 ||
          !Number.isSafeInteger(endMs) || endMs < startMs) return false;
      seen.add(segmentId);
      exact.push({ segmentId, text, startMs, endMs });
    }
    const _id = key(principal.tenantId, roomId);
    for (let i = 0; i < 8; i++) {
      const state = await collection.findOne({ _id });
      if (!canRead(state, principal, epoch) || state.snapshot?.kind === 'speech' || revision <= (state.snapshot?.revision ?? -1)) return false;
      const next = { ...state, version: state.version + 1, snapshot: { revision, segments: exact } };
      if ((await collection.replaceOne({ _id, version: state.version }, next)).modifiedCount === 1) return true;
    }
    throw Error("consent_contention");
  }

  // Only an authenticated, call-bound pipeline may call this method. Receipt
  // time is not a media timestamp. Call closure and withdrawal rules are unchanged.
  async function appendSpeech(principal, { roomId, epoch, streamId, ordinal, text } = {}) {
    if (!validRequest(principal, roomId, epoch, 0) || !id(streamId) ||
        !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal > 999 ||
        typeof text !== "string" || !text.trim() || text.length > 1000) return null;
    const _id = key(principal.tenantId, roomId);
    const utterance = text.trim();
    for (let i = 0; i < 8; i++) {
      const state = await collection.findOne({ _id });
      if (!canRead(state, principal, epoch) || (state.snapshot && state.snapshot.kind !== "speech")) return null;
      const segments = state.snapshot?.segments ?? [];
      const existing = segments.find(segment => segment.speakerId === principal.accountId &&
        segment.streamId === streamId && segment.ordinal === ordinal);
      if (existing) return (existing.originalDigest ?? textDigest(existing.text)) === textDigest(utterance)
        ? { revision: existing.addedInRevision, segmentId: existing.segmentId } : null;
      if (segments.length >= 80) return null;
      const revision = (state.snapshot?.revision ?? -1) + 1;
      const segment = { segmentId: randomUUID(), speakerId: principal.accountId, streamId, ordinal,
        text: utterance, receivedAt: new Date().toISOString(), addedInRevision: revision };
      const next = { ...state, version: state.version + 1,
        snapshot: { ...state.snapshot, kind: "speech", revision,
          ...(requireSpeakerReview && { requireSpeakerReview: true }),
          segments: [...segments, segment] } };
      if ((await collection.replaceOne({ _id, version: state.version }, next)).modifiedCount === 1) {
        return { revision, segmentId: segment.segmentId };
      }
    }
    throw Error("consent_contention");
  }

  // Private review seam only; no deployed route mounts this method.
  // An explicit, self-authored correction changes the current revision under
  // the same CAS boundary as consent. History is available only by exact citation.
  async function correctSpeech(principal, { roomId, epoch, revision, segmentId, text, confirmation } = {}, speakerReviewOnly = false) {
    if (!reviewEnabled || !validRequest(principal, roomId, epoch, revision) ||
        revision >= Number.MAX_SAFE_INTEGER || !id(segmentId) ||
        confirmation !== "confirm-transcript-correction" ||
        typeof text !== "string" || !text.trim() || text.length > 1000) return null;
    const _id = key(principal.tenantId, roomId);
    const replacement = text.trim();
    for (let i = 0; i < 8; i++) {
      const state = await collection.findOne({ _id });
      if (!state || state.epoch !== epoch || !state.roster.includes(principal.accountId)) return null;
      const slot = state.active ? "snapshot" : "finalized";
      const current = state[slot];
      if (state.active ? !canRead(state, principal, epoch) : !(current?.expiresAt > now())) return null;
      if (current?.kind !== "speech" || current.revision !== revision ||
          (speakerReviewOnly && current.requireSpeakerReview !== true)) return null;
      const segment = current.segments.find(s => s.segmentId === segmentId);
      const history = current.correctionHistory ?? [];
      if (segment?.speakerId !== principal.accountId ||
          (segment.text === replacement && (!current.requireSpeakerReview || Number.isSafeInteger(segment.reviewedInRevision))) ||
          (segment.text !== replacement && history.length >= 8)) return null;
      const nextRevision = revision + 1;
      const corrected = { ...segment, text: replacement, correctedInRevision: nextRevision,
        originalDigest: segment.originalDigest ?? textDigest(segment.text),
        ...(current.requireSpeakerReview && { reviewedInRevision: nextRevision }) };
      const next = { ...state, version: state.version + 1, [slot]: {
        ...current, revision: nextRevision,
        segments: current.segments.map(s => s.segmentId === segmentId ? corrected : s),
        correctionHistory: replacement !== segment.text
          ? [...history, { revision, segments: evidence(current) }] : history } };
      if ((await collection.replaceOne({ _id, version: state.version }, next)).modifiedCount === 1)
        return { revision: nextRevision, segmentId };
    }
    throw Error("consent_contention");
  }

  const confirmReviewedSpeech = (principal, refs) => requireSpeakerReview
    ? correctSpeech(principal, refs, true) : null;

  async function readExactHistoricalCitation(principal, { roomId, epoch, revision, segmentId } = {}) {
    if (!reviewEnabled || !validRequest(principal, roomId, epoch, revision) || !id(segmentId)) return null;
    const state = await collection.findOne({ _id: key(principal.tenantId, roomId) });
    if (!state || state.epoch !== epoch || !state.roster.includes(principal.accountId)) return null;
    const snapshot = state.active ? state.snapshot : state.finalized;
    if (state.active ? !canRead(state, principal, epoch) : !(snapshot?.expiresAt > now())) return null;
    const historical = snapshot?.correctionHistory?.find(item => item.revision === revision);
    const segment = historical?.segments?.find(item => item.segmentId === segmentId);
    return segment ? { revision, segmentId, text: segment.text, superseded: true } : null;
  }

  // Meeting participation/recording is not permission to retain a recap.
  // The signed-in route must bind principal to the verified call and epoch.
  async function allowPostCallRecap(principal, { roomId, epoch } = {}) {
    if (!validRequest(principal, roomId, epoch, 0)) return false;
    const _id = key(principal.tenantId, roomId);
    for (let i = 0; i < 8; i++) {
      const state = await collection.findOne({ _id });
      if (!canRead(state, principal, epoch)) return false;
      const grants = state.recapGrants ?? [];
      if (grants.includes(principal.accountId)) return true;
      const next = { ...state, recapGrants: [...grants, principal.accountId], version: state.version + 1 };
      if ((await collection.replaceOne({ _id, version: state.version }, next)).modifiedCount === 1) return true;
    }
    throw Error("consent_contention");
  }

  // Trusted room controller only, on intentional completion (never for a
  // browser-supplied end event). Fail closed if any retention approval is absent.
  async function finishForPostCallRecap({ tenantId, roomId, epoch, fictionalOwnerId } = {}) {
    if (!id(tenantId) || !id(roomId) || !id(epoch)) return null;
    const _id = key(tenantId, roomId);
    for (let i = 0; i < 8; i++) {
      const state = await collection.findOne({ _id });
      if (state?.epoch !== epoch) return null;
      if (!state.active) return state.finalized?.expiresAt > now() ? state.finalized.revision : null;
      const allowed = state.snapshot?.kind === "speech" && recordingAllowed(state) &&
        state.roster.every(account => state.recapGrants?.includes(account));
      const fictionalOwner = id(fictionalOwnerId) && state.roster.includes(fictionalOwnerId) ? fictionalOwnerId : null;
      const time=now();
      const finalized = allowed && retentionDeadline>time ? { ...state.snapshot,
        expiresAt: Math.min(retentionDeadline,time + 24 * 60 * 60 * 1000),
        ...(fictionalOwner && {fictionalOwnerId:fictionalOwner}) } : null;
      const next = { ...state, active: false, granted: [], recapGrants: [], snapshot: null,
        finalized, version: state.version + 1 };
      if ((await collection.replaceOne({ _id, version: state.version }, next)).modifiedCount === 1) {
        return finalized?.revision ?? null;
      }
    }
    throw Error("consent_contention");
  }

  async function readFinalizedSpeech(principal, { roomId, epoch, revision } = {}) {
    if (!validRequest(principal, roomId, epoch, revision)) return null;
    const state = await collection.findOne({ _id: key(principal.tenantId, roomId) });
    if (!state || state.active || state.epoch !== epoch || !state.roster.includes(principal.accountId) ||
        state.finalized?.revision !== revision || state.finalized.expiresAt <= now()) return null;
    return { revision, segments: evidence(state.finalized) };
  }

  // Exact fictional scope only. This returns no text; the authorized reader
  // must subsequently read the same finalized revision and recheck after work.
  async function locateFictionalRecap(accountId, {roomId,epoch,revision}={}, {ownerOnly=true}={}) {
    if (!id(accountId) || !id(roomId) || !id(epoch) || !Number.isSafeInteger(revision) || revision<0 ||
        typeof collection.findExactFictionalRecap!=="function") return null;
    const row=await collection.findExactFictionalRecap({roomId,epoch,revision,now:now()});
    if (!row || row.roomId!==roomId || row.epoch!==epoch || row.revision!==revision ||
        !id(row.tenantId) || !id(row.fictionalOwnerId) || !Array.isArray(row.roster) ||
        !row.roster.includes(accountId) || (ownerOnly && row.fictionalOwnerId!==accountId) ||
        !Number.isSafeInteger(row.expiresAt) || row.expiresAt<=now()) return null;
    return {tenantId:row.tenantId,roomId,epoch,revision,expiresAt:row.expiresAt};
  }

  const supportsDurableLatest = typeof collection.findLatestFictionalRecap === "function";
  async function locateLatestFictionalRecap(accountId) {
    if (!supportsDurableLatest || !id(accountId)) return null;
    const row=await collection.findLatestFictionalRecap({accountId,now:now()});
    if (!id(row?.roomId) || !id(row.epoch) || !id(row.tenantId) || !id(row.fictionalOwnerId) ||
        !Array.isArray(row.roster) || !row.roster.includes(accountId) || !Number.isSafeInteger(row.revision) ||
        row.revision<0 || !Number.isSafeInteger(row.expiresAt) || row.expiresAt<=now()) return null;
    const {roomId,epoch,tenantId,revision,expiresAt,fictionalOwnerId}=row;
    return {roomId,epoch,tenantId,revision,expiresAt,fictionalOwnerId};
  }

  // Withdraw atomically with the active epoch's opts or a sealed recap. This
  // clears both the transcript and the ability to answer from its old citations.
  async function withdrawPostCallRecap(principal, { roomId, epoch } = {}) {
    if (!validRequest(principal, roomId, epoch, 0)) return false;
    const _id = key(principal.tenantId, roomId);
    for (let i = 0; i < 8; i++) {
      const state = await collection.findOne({ _id });
      if (!state || state.epoch !== epoch || !state.roster.includes(principal.accountId)) return false;
      if (!state.active && !state.finalized) return true;
      const next = { ...state, epoch: state.active ? randomUUID() : epoch,
        granted: [], recapGrants: [], snapshot: null, finalized: null, version: state.version + 1 };
      if ((await collection.replaceOne({ _id, version: state.version }, next)).modifiedCount === 1) return true;
    }
    throw Error("consent_contention");
  }

  async function readSnapshot(principal, { roomId, epoch, revision }, includeProvisional) {
    if (!validRequest(principal, roomId, epoch, revision)) return null;
    const state = await collection.findOne({ _id: key(principal.tenantId, roomId) });
    if (!canRead(state, principal, epoch) || state.snapshot?.revision !== revision) return null;
    return { revision, segments: evidence(state.snapshot, includeProvisional) };
  }
  const readRevision = (principal, refs) => readSnapshot(principal, refs, false);
  async function readProvisionalForReview(principal, refs) {
    if (!requireSpeakerReview) return null;
    const snapshot = await readSnapshot(principal, refs, true);
    return snapshot && {revision: snapshot.revision, segments: snapshot.segments.map(s => ({
      segmentId: s.segmentId, text: s.text,
      reviewed: Number.isSafeInteger(s.reviewedInRevision),
      editable: s.speakerId === principal.accountId,
    }))};
  }

  return { setRoom, setConsent, authorize, readConsent, ingest, appendSpeech, correctSpeech, readExactHistoricalCitation, readRevision, readProvisionalForReview, confirmReviewedSpeech, allowPostCallRecap, finishForPostCallRecap, readFinalizedSpeech, locateFictionalRecap, locateLatestFictionalRecap, supportsDurableLatest, withdrawPostCallRecap };
}
