import { createCitedAnswerComposer } from "./cited-answer-composer.mjs";

// Exact current-revision adapter, not a public route. The trusted call context
// must supply roomId and epoch; allowed rooms are not chosen by the browser.
export function createSpeechCitedAnswer(ledger, { finalized = false } = {}) {
  const readRevision = finalized ? ledger?.readFinalizedSpeech : ledger?.readRevision;
  if (typeof readRevision !== "function") throw new TypeError("Consent ledger required");
  return async (principal, { roomId, epoch, revision }, question) => {
    const resolveSnapshot = p => readRevision(p, { roomId, epoch, revision });
    const compose = createCitedAnswerComposer({
      async retrieve(p) {
        const snapshot = await resolveSnapshot(p);
        // Use the composer's text relevance check, not an unverified semantic
        // score. Keep this bounded by the consent ledger and newest-first.
        const segments = snapshot?.segments.filter(s => typeof s.speakerId === "string") ?? [];
        const tokens = text => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
        const match = tokens(question);
        const score = ({text}) => [...tokens(text)].filter(token => match.has(token)).length;
        return segments.slice().reverse().map(s => ({
          score: score(s),
          ref: { type: "meetingSegment", meetingId: roomId, generation: epoch, revision, segmentId: s.segmentId },
        })).sort((a, b) => b.score - a.score);
      },
      async resolveEvidence(p, ref) {
        if (ref.meetingId !== roomId || ref.generation !== epoch || ref.revision !== revision) return null;
        const snapshot = await resolveSnapshot(p);
        return snapshot?.segments.find(s => s.segmentId === ref.segmentId && typeof s.speakerId === "string") ?? null;
      },
    });
    return compose.answer(principal, { meetingIds: [roomId], question });
  };
}
