import { createHash, randomBytes } from "node:crypto";

// In-memory registry of server-created 1:1 call links. See CALL-ROOMS.md.
//
// - A link ID is 128 random bits (22 base64url chars). Only sha256(linkId) is
//   kept here, so a dump of this map does not reveal working links. Never log it.
// - The creator holds the host seat. The first other signed-in account that
//   claims the link takes the guest seat; both seats are then locked.
// - Every "no" from claim/revoke is the same null, so callers can give a single
//   generic "unavailable" answer (unknown, expired, revoked and full look alike).
// - State lives in this process only: a restart fails closed (links stop working).

export const CALL_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;
export const isCallId = value => typeof value === "string" && CALL_ID_PATTERN.test(value);

const validUser = user => user && typeof user.id === "string" && user.id.length > 0 && user.id.length <= 200;
const nameOf = user => typeof user?.username === "string" ? user.username.slice(0, 100) : "";

export function createCallRooms({
  now = Date.now, ttlMs = 7_200_000, maxActivePerHost = 3, maxRooms = 200,
  attempt = async () => true, createsPerHour = 20, newCallId = () => randomBytes(16).toString("base64url"),
} = {}) {
  const rooms = new Map(); // keyOf(callId) -> room

  const keyOf = callId => createHash("sha256").update(callId).digest("base64url");
  const live = room => Boolean(room) && !room.revoked && room.expiresAt > now();
  const usable = key => {
    const room = rooms.get(key);
    if (live(room)) return room;
    if (room) rooms.delete(key);
    return null;
  };
  const otherSeat = (room, userId) => userId === room.hostId ? room.guestId
    : userId === room.guestId ? room.hostId : undefined;
  const seatedSockets = room => [...room.seats.values()].filter(Boolean);

  function sweep() {
    const removed = [];
    for (const [key, room] of rooms) {
      if (live(room)) continue;
      rooms.delete(key);
      removed.push({ key, socketIds: seatedSockets(room) });
    }
    return removed;
  }

  const activeFor = userId => {
    let count = 0;
    for (const room of rooms.values()) if (room.hostId === userId) count++;
    return count;
  };
  // Cheap caps are checked before and after the (possibly async) rate limit so
  // concurrent creates cannot overshoot them.
  const capped = userId => {
    sweep();
    if (activeFor(userId) >= maxActivePerHost) return { status: 429, code: "TRY_AGAIN_LATER" };
    if (rooms.size >= maxRooms) return { status: 503, code: "calls_unavailable" };
    return null;
  };

  return {
    async create(user) {
      if (!validUser(user)) return { status: 503, code: "calls_unavailable" };
      const early = capped(user.id);
      if (early) return early;
      let allowed;
      try { allowed = await attempt("call-create:" + user.id, now(), 3_600_000, createsPerHour); }
      catch { return { status: 503, code: "calls_unavailable" }; }
      if (allowed !== true) return { status: 429, code: "TRY_AGAIN_LATER" };
      const late = capped(user.id);
      if (late) return late;
      let callId, key;
      for (let tries = 0; tries < 4; tries++) {
        const candidate = newCallId();
        if (isCallId(candidate) && !rooms.has(keyOf(candidate))) { callId = candidate; key = keyOf(candidate); break; }
      }
      if (!key) return { status: 503, code: "calls_unavailable" };
      const createdAt = now();
      rooms.set(key, {
        key, hostId: user.id, hostName: nameOf(user), guestId: null, guestName: "",
        seats: new Map([[user.id, null]]), createdAt, expiresAt: createdAt + ttlMs, revoked: false,
      });
      return { status: 201, callId, expiresAt: createdAt + ttlMs };
    },

    // Returns the caller's seat, or null for every kind of "no".
    claim(callId, user) {
      if (!isCallId(callId) || !validUser(user)) return null;
      const room = usable(keyOf(callId));
      if (!room) return null;
      let role;
      if (user.id === room.hostId) role = "host";
      else if (room.guestId === null) {
        room.guestId = user.id;
        room.guestName = nameOf(user);
        room.seats.set(user.id, null);
        role = "guest";
      } else if (user.id === room.guestId) role = "guest";
      else return null;
      const peerId = otherSeat(room, user.id);
      const peer = peerId ? {
        name: peerId === room.hostId ? room.hostName : room.guestName,
        present: Boolean(room.seats.get(peerId)),
      } : null;
      return { key: room.key, role, expiresAt: room.expiresAt, peer };
    },

    // One live socket per seat. `replace` lets the caller take over a seat whose
    // current socket it has proven stale (see signaling.js).
    attach(key, userId, socketId, { replace = false } = {}) {
      const room = usable(key);
      if (!room || !room.seats.has(userId) || typeof socketId !== "string" || !socketId) return false;
      const current = room.seats.get(userId);
      if (current && current !== socketId && !replace) return false;
      room.seats.set(userId, socketId);
      return true;
    },

    // Clears the seat only if it still belongs to this socket (reconnect races).
    detach(key, userId, socketId) {
      const room = rooms.get(key);
      if (!room || !room.seats.has(userId) || room.seats.get(userId) !== socketId) return false;
      room.seats.set(userId, null);
      return true;
    },

    seatSocket(key, userId) {
      const room = usable(key);
      return room?.seats.get(userId) ?? null;
    },

    peerSocket(key, userId) {
      const room = usable(key);
      if (!room) return null;
      const peerId = otherSeat(room, userId);
      return peerId ? room.seats.get(peerId) ?? null : null;
    },

    // Null when unknown, expired or revoked.
    room(key) {
      const room = usable(key);
      return room ? { hostId: room.hostId, guestId: room.guestId, expiresAt: room.expiresAt, revoked: false } : null;
    },

    // Host only. Null for every other case, so a non-host learns nothing.
    revoke(callId, userId) {
      if (!isCallId(callId) || typeof userId !== "string") return null;
      const key = keyOf(callId);
      const room = usable(key);
      if (!room || room.hostId !== userId) return null;
      room.revoked = true;
      rooms.delete(key);
      return { key, socketIds: seatedSockets(room) };
    },

    sweep,
    get size() { return rooms.size; },
  };
}
