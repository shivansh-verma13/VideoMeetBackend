// In-memory stand-in for the small MongoDB collection surface that the meeting-ai
// stores use (public-reviewed-history.mjs and recap-drafts.mjs). LOCAL MODE ONLY:
// data is lost on restart, which the 24 h retention makes acceptable for local use.
//
// Supported subset: createIndex (no-op), insertOne (dup _id -> {code:11000}),
// findOne, find(...).toArray()/sort()/limit(), updateOne ($set, $unset),
// deleteOne, deleteMany, countDocuments.
// Filters: equality, array-contains (scalar vs array field), $eq $ne $gt $gte $lt
// $lte $in. Dotted paths are read-only (filters/sort/projection), not written.
// A document whose `purgeAt` Date is <= now() behaves as already deleted (TTL index).

const isPlain = v => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date);
const norm = v => (v instanceof Date ? v.getTime() : v);
const pathGet = (doc, path) => path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), doc);
const same = (a, b) => {
  a = norm(a); b = norm(b);
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
};
const cmp = (a, b) => {
  a = norm(a); b = norm(b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  return NaN;
};
const OPS = {
  $eq: (v, c) => same(v, c),
  $ne: (v, c) => !same(v, c),
  $gt: (v, c) => cmp(v, c) > 0,
  $gte: (v, c) => cmp(v, c) >= 0,
  $lt: (v, c) => cmp(v, c) < 0,
  $lte: (v, c) => cmp(v, c) <= 0,
  $in: (v, c) => Array.isArray(c) && c.some(x => same(v, x))
};

function fieldMatches(value, cond) {
  if (isPlain(cond) && Object.keys(cond).some(k => k.startsWith("$"))) {
    return Object.entries(cond).every(([op, c]) => {
      const fn = OPS[op];
      if (!fn) throw TypeError("Unsupported operator " + op);
      return fn(value, c) || (Array.isArray(value) && op !== "$ne" && value.some(x => fn(x, c)));
    });
  }
  if (Array.isArray(value) && !Array.isArray(cond)) return value.some(x => same(x, cond));
  return same(value, cond);
}
const matches = (doc, filter = {}) =>
  Object.entries(filter).every(([k, cond]) => fieldMatches(pathGet(doc, k), cond));

function project(doc, projection) {
  if (!projection || !Object.keys(projection).length) return structuredClone(doc);
  const entries = Object.entries(projection).filter(([k]) => k !== "_id");
  const include = entries.some(([, v]) => v);
  const out = {};
  if (include) {
    if (projection._id !== 0 && projection._id !== false) out._id = doc._id;
    for (const [k, v] of entries) if (v && k in doc) out[k] = structuredClone(doc[k]);
    return out;
  }
  const copy = structuredClone(doc);
  for (const [k] of Object.entries(projection)) delete copy[k];
  return copy;
}

export function createMemoryCollection({ now = Date.now } = {}) {
  const docs = new Map();
  const sweep = () => {
    const t = now();
    for (const [id, d] of docs) if (d.purgeAt instanceof Date && d.purgeAt.getTime() <= t) docs.delete(id);
  };
  const live = filter => { sweep(); return [...docs.values()].filter(d => matches(d, filter)); };
  function query(filter, opts = {}) {
    let sortSpec = opts.sort, lim = opts.limit;
    const run = () => {
      let rows = live(filter);
      if (sortSpec) {
        const keys = Object.entries(sortSpec);
        rows = rows.sort((a, b) => {
          for (const [k, dir] of keys) {
            const x = pathGet(a, k), y = pathGet(b, k);
            const c = cmp(x, y);
            if (c) return (Number.isNaN(c) ? 0 : c) * (dir < 0 ? -1 : 1);
          }
          return 0;
        });
      }
      if (Number.isSafeInteger(lim) && lim > 0) rows = rows.slice(0, lim);
      return rows.map(d => project(d, opts.projection));
    };
    const cursor = {
      sort(s) { sortSpec = s; return cursor; },
      limit(n) { lim = n; return cursor; },
      toArray: async () => run()
    };
    return cursor;
  }
  return {
    async createIndex() { return "memory-index"; },
    async insertOne(doc) {
      sweep();
      if (!doc || typeof doc._id !== "string") throw TypeError("_id string required");
      if (docs.has(doc._id)) throw Object.assign(Error("E11000 duplicate key error"), { code: 11000 });
      docs.set(doc._id, structuredClone(doc));
      return { acknowledged: true, insertedId: doc._id };
    },
    async findOne(filter, opts = {}) {
      const [d] = live(filter);
      return d ? project(d, opts.projection) : null;
    },
    find: (filter, opts) => query(filter, opts),
    async updateOne(filter, update) {
      const [d] = live(filter);
      if (!d) return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
      const keys = Object.keys(update ?? {});
      if (!keys.length || keys.some(k => k !== "$set" && k !== "$unset")) throw TypeError("Unsupported update");
      for (const [k, v] of Object.entries(update.$set ?? {})) d[k] = structuredClone(v);
      for (const k of Object.keys(update.$unset ?? {})) delete d[k];
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    },
    async deleteOne(filter) {
      const [d] = live(filter);
      if (d) docs.delete(d._id);
      return { acknowledged: true, deletedCount: d ? 1 : 0 };
    },
    async deleteMany(filter) {
      const rows = live(filter);
      for (const d of rows) docs.delete(d._id);
      return { acknowledged: true, deletedCount: rows.length };
    },
    async countDocuments(filter) { return live(filter).length; }
  };
}
