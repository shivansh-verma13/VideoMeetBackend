const safeRef = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const revisionNumber = value => Number.isSafeInteger(value) && value >= 0;
const sameRefs = (a,b) => a?.roomId === b.roomId && a.epoch === b.epoch && a.revision === b.revision;

/**
 * Adapter for the Notes proof reader and MCP approval lookup. Both dependencies
 * are server-only: a persisted immutable approval and a current evidence reader
 * whose explicit export grant is independent of transcription/recap consent.
 * Never fetch evidence from an untrusted URL or accept it from the caller.
 */
export function createCurrentExportApprovalReader({ loadApproval, readExportEvidence }) {
  if (typeof loadApproval !== "function" || typeof readExportEvidence !== "function") throw new Error("INVALID_EXPORT_READER");
  return async (userId, proposalId) => {
    if (!safeRef(userId) || !safeRef(proposalId)) return null;
    const approval = await loadApproval(userId, proposalId);
    if (approval?.userId !== userId || approval.proposalId !== proposalId || approval.status !== "approved" ||
        !safeRef(approval.recap?.roomId) || !safeRef(approval.recap.epoch) || !revisionNumber(approval.recap.revision) ||
        !Array.isArray(approval.sources) || !approval.sources.length || approval.sources.length > 50) return null;
    const refs = { roomId: approval.recap.roomId, epoch: approval.recap.epoch, revision: approval.recap.revision };
    const citations = new Set();
    for (const cite of approval.sources) {
      if (cite?.meetingId !== refs.roomId || !safeRef(cite.segmentId) || citations.has(cite.segmentId)) return null;
      citations.add(cite.segmentId);
    }
    const evidence = await readExportEvidence(userId, refs);
    if (evidence?.userId !== userId || evidence.exportAllowed !== true || !sameRefs(evidence, refs) ||
        !Array.isArray(evidence.segments)) return null;
    const available = new Set(evidence.segments.map(segment => segment?.segmentId));
    if ([...citations].some(cite => !available.has(cite))) return null;
    // Return the exact immutable snapshot and citation identities, never raw transcript segments.
    return structuredClone(approval);
  };
}
