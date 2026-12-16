import { randomUUID } from "node:crypto";

const id = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const key = (tenantId, roomId) => JSON.stringify([tenantId, roomId]);
const recordingAllowed = s => s.active && s.roster.length > 0 &&
  s.roster.every(account => s.granted.includes(account));

// The collection is authoritative. Only the verified signaling service may call
// setRoom. HTTP handlers can call setConsent only with their session principal.
// A server-generated roomId must denote a single call, not be reused on redial.
export function createConsentLedger(collection) {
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
        ...(!granted ? { snapshot: null } : {}) };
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
      if (!canRead(state, principal, epoch) || revision <= (state.snapshot?.revision ?? -1)) return false;
      const next = { ...state, version: state.version + 1, snapshot: { revision, segments: exact } };
      if ((await collection.replaceOne({ _id, version: state.version }, next)).modifiedCount === 1) return true;
    }
    throw Error("consent_contention");
  }

  async function readRevision(principal, { roomId, epoch, revision }) {
    if (!validRequest(principal, roomId, epoch, revision)) return null;
    const state = await collection.findOne({ _id: key(principal.tenantId, roomId) });
    if (!canRead(state, principal, epoch) || state.snapshot?.revision !== revision) return null;
    return { revision, segments: state.snapshot.segments.map(segment => ({ ...segment })) };
  }

  return { setRoom, setConsent, authorize, ingest, readRevision };
}
