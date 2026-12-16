const identifier = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const index = "videomeet_transcript_vectors";

export function transcriptVectorIndex(dimensions) {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 8192) throw Error("Invalid dimensions");
  return { name: index, type: "vectorSearch", definition: { fields: [
    { type: "vector", path: "embedding", numDimensions: dimensions, similarity: "cosine" },
    ...["tenantId", "participantIds", "meetingId", "current", "modelVersion"].map(path => ({ type: "filter", path })),
  ] } };
}

// Search-index rows supply candidate IDs, never authoritative text or ACLs.
export function createAtlasTranscriptCandidates({ collection, cite, maySearch, dimensions, modelVersion }) {
  transcriptVectorIndex(dimensions);
  if (typeof cite !== "function" || typeof maySearch !== "function" || !identifier(modelVersion)) throw Error("Invalid Atlas adapter configuration");
  return async function search(principal, { meetingIds, vector }) {
    if (!identifier(principal?.tenantId) || !identifier(principal?.accountId) ||
        !Array.isArray(meetingIds) || meetingIds.length > 10 || !meetingIds.every(identifier) ||
        !Array.isArray(vector) || vector.length !== dimensions || !vector.every(Number.isFinite) ||
        !vector.some(v => v !== 0)) throw Error("Invalid search input");
    const authorized = [];
    for (const meetingId of new Set(meetingIds)) if (await maySearch(principal, meetingId)) authorized.push(meetingId);
    if (!authorized.length) return [];
    const rows = await collection.aggregate([
      { $vectorSearch: { index, path: "embedding", queryVector: vector, numCandidates: 100, limit: 20, filter: { $and: [
        { tenantId: { $eq: principal.tenantId } }, { participantIds: { $eq: principal.accountId } },
        { meetingId: { $in: authorized } }, { current: { $eq: true } }, { modelVersion: { $eq: modelVersion } },
      ] } } },
      { $project: { _id: 0, tenantId: 1, meetingId: 1, revision: 1, generation: 1, segmentId: 1, score: { $meta: "vectorSearchScore" } } },
    ], { maxTimeMS: 2500 }).toArray();
    const hits = [];
    for (const row of rows.slice(0, 20)) {
      if (row.tenantId !== principal.tenantId || !authorized.includes(row.meetingId) || !identifier(row.generation) ||
          !Number.isSafeInteger(row.revision) || row.revision < 0 || !identifier(row.segmentId) ||
          !Number.isFinite(row.score) || row.score < 0 || row.score > 1) continue;
      const ref = { type: "meetingSegment", meetingId: row.meetingId, revision: row.revision,
        generation: row.generation, segmentId: row.segmentId };
      const segment = await cite(principal, ref);
      if (segment) hits.push({ score: row.score, ref, segment });
      if (hits.length >= 5) break;
    }
    return hits;
  };
}
