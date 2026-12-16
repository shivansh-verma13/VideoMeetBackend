// Server-only cleanup. Schedule only in an isolated, consented environment.
// Keep the terminal room marker, but physically remove the transcript payload.
export async function purgeExpiredSpeech(collection, { now = Date.now(), limit = 50 } = {}) {
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("Invalid retention sweep bounds");
  }
  const expired = { active: false, "finalized.expiresAt": { $lte: now } };
  const rows = await collection.find(expired, { projection: { _id: 1, version: 1 } })
    .sort({ "finalized.expiresAt": 1, _id: 1 }).limit(limit).toArray();
  let removed = 0;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.version) || row.version < 0 || row.version >= Number.MAX_SAFE_INTEGER) continue;
    const result = await collection.updateOne(
      { ...expired, _id: row._id, version: row.version },
      { $unset: { finalized: "" }, $inc: { version: 1 } },
    );
    removed += result.modifiedCount;
  }
  return { checked: rows.length, removed };
}
