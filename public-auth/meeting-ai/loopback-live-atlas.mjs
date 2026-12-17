import { createLiveAtlasTranscriptCandidates } from "./live-atlas-transcript-candidates.mjs";

// Request deadlines bound caller latency; the occupied slot is released only
// when the backend work actually settles, even if a dependency ignores abort.
function bounded(fn, ms) {
  let occupied = false;
  return async (...args) => {
    if (occupied) throw Error("Vector stage busy");
    occupied = true;
    const abort = new AbortController();
    let timeout;
    const operation = Promise.resolve().then(() => fn(...args, abort.signal))
      .finally(() => { occupied = false; });
    try {
      return await Promise.race([operation, new Promise((_, reject) => {
        timeout = setTimeout(() => {
          abort.abort();
          reject(Error("Vector stage timed out"));
        }, ms);
      })]);
    } finally {
      clearTimeout(timeout);
    }
  };
}

export function createLoopbackLiveAtlas({ ledger, collection, embedLocal, dimensions,
  modelVersion, now, embeddingMs=500, searchMs=900 } = {}) {
  if (typeof ledger?.readRevision !== "function" || typeof embedLocal !== "function" ||
      ![embeddingMs,searchMs].every(ms => Number.isInteger(ms) && ms >= 1 && ms <= 1500)) {
    throw TypeError("Invalid loopback vector dependencies");
  }
  const read = (p, scope) => ledger.readRevision(p, scope);
  const vector = createLiveAtlasTranscriptCandidates({
    collection, dimensions, modelVersion, now,
    maySearchRevision: async (p, scope) => Boolean(await read(p, scope)),
    cite: async (p, ref) => {
      const snapshot = await read(p, {roomId:ref.meetingId,epoch:ref.generation,revision:ref.revision});
      const segment = snapshot?.segments.find(s => s.segmentId === ref.segmentId);
      return typeof segment?.speakerId === "string" ? {segmentId:segment.segmentId} : null;
    },
  });
  return {
    dimension: dimensions,
    embedLocal: bounded(embedLocal,embeddingMs),
    vector: bounded(vector,searchMs),
  };
}
