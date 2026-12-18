// Review-only excerpts from exactly one retained, authorized speech revision.
// This module has no write, retrieval, indexing, network or model capability.
const id = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const modes = new Set(["brief", "recap"]);
const limits = { brief: 2, recap: 3 };
const sectionOrder = {
  brief: ["discussion", "open_questions", "decision_cues", "suggested_follow_ups"],
  recap: ["decision_cues", "open_questions", "suggested_follow_ups", "discussion"],
};
const titles = {
  discussion: "Discussion excerpts",
  open_questions: "Questions to review",
  decision_cues: "Decision-related excerpts",
  suggested_follow_ups: "Suggested follow-ups (unapproved)",
};
const unavailable = (kind, reason) => ({
  status: "no_draft", kind, reason, sections: [], evidence: [],
  requiresApprovalForActions: true, actions: [], saved: false,
});

function normalize(snapshot, expectedRevision) {
  if (snapshot?.revision !== expectedRevision || !Array.isArray(snapshot.segments) ||
      snapshot.segments.length > 80) return null;
  const seen = new Set(), exact = [];
  for (const { segmentId, speakerId, text } of snapshot.segments.map(part => part ?? {})) {
    if (!id(segmentId) || !id(speakerId) || seen.has(segmentId) ||
        typeof text !== "string" || !text.trim() || text.length > 1000) return null;
    seen.add(segmentId);
    exact.push({ segmentId, speakerId, text });
  }
  return exact;
}

function sectionFor(text) {
  const cue = text.trim();
  if (cue.endsWith("?")) return "open_questions";
  if (/^(?:we|the team)\s+(?:agreed|decided)\s+to\s/i.test(cue) ||
      /^the decision (?:is|was) to\s/i.test(cue)) return "decision_cues";
  if (/^action item\s*:\s*\S/i.test(cue) ||
      /^(?:i['’]ll|i will)\s+(?:send|share|check|review|confirm|prepare|draft|test|follow up)\b/i.test(cue)) {
    return "suggested_follow_ups";
  }
  return "discussion";
}

export function createRetainedDraftComposer(ledger) {
  if (typeof ledger?.readFinalizedSpeech !== "function") throw new TypeError("Retained consent ledger required");

  return async function compose(principal, { roomId, epoch, revision } = {}, kind) {
    if (!modes.has(kind) || !id(principal?.tenantId) || !id(principal?.accountId) ||
        !id(roomId) || !id(epoch) || !Number.isSafeInteger(revision) || revision < 0) {
      throw new TypeError("Authorized retained draft scope required");
    }
    const reader = { tenantId: principal.tenantId, accountId: principal.accountId };
    const scope = { roomId, epoch, revision };
    const read = () => ledger.readFinalizedSpeech(reader, scope);
    const exact = normalize(await read(), revision);
    if (!exact?.length) return unavailable(kind, "insufficient_authorized_evidence");

    const groups = new Map(sectionOrder[kind].map(name => [name, []]));
    const evidenceById = new Map();
    let count = 0;
    for (const { segmentId, text } of exact) {
      const section = sectionFor(text);
      const items = groups.get(section);
      if (items.length >= limits[kind]) continue;
      const ref = { type: "meetingSegment", meetingId: roomId, generation: epoch, revision, segmentId };
      const evidenceId = [ref.type, roomId, epoch, revision, segmentId].join(":");
      evidenceById.set(evidenceId, { evidenceId, ref });
      items.push({
        kind: "transcript_quote", text, evidenceIds: [evidenceId],
        ...(section === "suggested_follow_ups" ? { approved: false } : {}),
      });
      if (++count >= (kind === "brief" ? 6 : 10)) break;
    }

    // Fail closed if retention expired, was withdrawn or the exact revision
    // changed between selection and release. Never return partial evidence.
    const current = normalize(await read(), revision);
    if (!current || current.length !== exact.length || exact.some((part, index) => {
      const candidate = current[index];
      return part.segmentId !== candidate.segmentId || part.speakerId !== candidate.speakerId || part.text !== candidate.text;
    })) return unavailable(kind, "insufficient_authorized_evidence");

    const sections = [...groups].filter(([, items]) => items.length)
      .map(([id, items]) => ({ id, title: titles[id], items }));
    const evidence = sections.flatMap(({ items }) => items.map(({ evidenceIds: [id] }) => evidenceById.get(id)));
    return { status: "draft", kind, sections, evidence, requiresApprovalForActions: true, actions: [], saved: false };
  };
}
