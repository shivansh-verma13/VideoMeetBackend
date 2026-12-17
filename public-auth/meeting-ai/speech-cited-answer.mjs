import { createCitedAnswerComposer } from "./cited-answer-composer.mjs";
import { createStagedHybridRetrieval } from "./staged-hybrid-retrieval.mjs";

// Call context and optional candidate providers are supplied by the server.
// A provider may suggest a segment ID but cannot authorize it or supply its quote.
export function createSpeechCitedAnswer(ledger, { finalized = false, hybrid } = {}) {
  const readRevision = finalized ? ledger?.readFinalizedSpeech : ledger?.readRevision;
  if (typeof readRevision !== "function") throw new TypeError("Consent ledger required");
  if (hybrid && (typeof hybrid.embedLocal !== "function" || typeof hybrid.vector !== "function")) {
    throw new TypeError("Hybrid candidate adapters required");
  }
  return async (principal, { roomId, epoch, revision }, question) => {
    const scope = { roomId, epoch, revision };
    const resolveSnapshot = p => readRevision(p, scope);
    const resolveEvidence = async (p, ref) => {
      if (ref.meetingId !== roomId || ref.generation !== epoch || ref.revision !== revision) return null;
      const snapshot = await resolveSnapshot(p);
      return snapshot?.segments.find(s => s.segmentId === ref.segmentId && typeof s.speakerId === "string") ?? null;
    };
    const lexical = async (p, { query }) => {
      const snapshot = await resolveSnapshot(p);
      const segments = snapshot?.segments.filter(s => typeof s.speakerId === "string") ?? [];
      const tokens = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
      const match = tokens(query);
      const score = ({ text }) => [...tokens(text)].filter(token => match.has(token)).length;
      return segments.slice().reverse().map(s => ({
        score: score(s),
        ref: { type: "meetingSegment", meetingId: roomId, generation: epoch, revision, segmentId: s.segmentId },
      })).sort((a, b) => b.score - a.score);
    };
    const retrieve = hybrid ? createStagedHybridRetrieval({
      lexical,
      vector: async (p, query) => {
        if (!await resolveSnapshot(p)) return [];
        const rows = await hybrid.vector(p, query, { ...scope });
        return Array.isArray(rows) ? rows.filter(hit =>
          hit?.ref?.meetingId === roomId && hit.ref.generation === epoch && hit.ref.revision === revision) : [];
      },
      embedLocal: hybrid.embedLocal,
      maySearch: async (p, id) => id === roomId && Boolean(await resolveSnapshot(p)),
      resolveEvidence,
      dimension: hybrid.dimension,
      vectorEnabled: true,
    }).retrieve : lexical;
    const compose = createCitedAnswerComposer({ retrieve, resolveEvidence });
    return compose.answer(principal, { meetingIds: [roomId], question });
  };
}
