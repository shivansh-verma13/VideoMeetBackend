import { randomBytes, timingSafeEqual } from "node:crypto";
import { isCallId } from "./call-rooms.js";

// 1:1 call signalling. Two ways to ring someone:
// - Legacy: `calluser {userToCall:<socket id>}` (kept for the "My call ID" panel).
// - Call links (opt-in with `rooms` from createCallRooms): both people `joinroom`,
//   then the guest sends `calluser {room}` and the server picks the target socket.
// The event contract is documented in CALL-ROOMS.md.
//
// Returns {closeRoom, expireRooms, dispose} for the HTTP layer (DELETE /videomeet/calls/:id).
const defaultUserOf = socket => typeof socket.data?.userId === "string" && socket.data.userId
  ? { id: socket.data.userId, username: typeof socket.data.username === "string" ? socket.data.username : "" } : null;

export function registerCallSignaling(io, {
  isEligible = () => true, getSharedDeadline = () => undefined, now = Date.now, offerTimeoutMs = 65_000, onCallAccepted, onCallClosed,
  rooms = null, userOf = defaultUserOf, maxJoinFailures = 10,
} = {}) {
  const bySocket = new Map();
  const roomBySocket = new Map(); // socket id -> {key, userId, callId, role, name, resume}
  const joinFailures = new Map();
  const roomTimers = new Map();

  function finish(call, reason, disposition) {
    if (bySocket.get(call.caller) !== call || bySocket.get(call.callee) !== call) return;
    clearTimeout(call.offerTimer);
    clearTimeout(call.deadlineTimer);
    bySocket.delete(call.caller);
    bySocket.delete(call.callee);
    try { onCallClosed?.(call, disposition); } catch { /* Optional AI must not interrupt a call. */ }
    const payload = { callId: call.id, ...(reason && { reason }) };
    io.to(call.caller).emit("callended", payload);
    io.to(call.callee).emit("callended", payload);
  }

  function end(socket, callId, deliberate = false) {
    const call = bySocket.get(socket.id);
    if (call && call.id === callId) {
      const didExpire=expired(call);
      finish(call, didExpire ? "expired" : undefined, deliberate && !didExpire && call.answered ? "hangup" : undefined);
    }
  }

  const expired = call => call.expiresAt !== undefined && call.expiresAt <= now();
  function startDeadlineTimer(call) {
    if (call.expiresAt === undefined) return;
    call.deadlineTimer = setTimeout(() => {
      if (bySocket.get(call.caller) !== call) return;
      if (expired(call)) finish(call, "expired");
      else startDeadlineTimer(call); // Wall clock adjustments must not end calls early.
    }, Math.max(0, Math.min(2_147_483_647, call.expiresAt - now())));
    call.deadlineTimer.unref?.();
  }

  const liveSocket = id => {
    const socket = typeof id === "string" ? io.sockets.sockets.get(id) : undefined;
    return socket?.connected ? socket : null;
  };
  const sameToken = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b));

  // Removes every socket of a closed room and tells it why. Any call between
  // the two seats ends with it.
  function closeSockets(key, reason) {
    clearTimeout(roomTimers.get(key));
    roomTimers.delete(key);
    for (const [socketId, state] of [...roomBySocket]) {
      if (state.key !== key) continue;
      roomBySocket.delete(socketId);
      const call = bySocket.get(socketId);
      if (call?.room === key) {
        finish(call, reason === "expired" ? "expired" : undefined,
          reason === "ended" && call.answered && !expired(call) ? "hangup" : undefined);
      }
      io.to(socketId).emit("roomclosed", { callId: state.callId, reason });
    }
  }

  function expireRooms() {
    if (!rooms) return 0;
    rooms.sweep();
    const keys = new Set([...roomBySocket.values()].map(state => state.key).filter(key => !rooms.room(key)));
    for (const key of keys) closeSockets(key, "expired");
    return keys.size;
  }

  function watchExpiry(key, expiresAt) {
    if (roomTimers.has(key)) return;
    const arm = () => {
      const timer = setTimeout(() => {
        roomTimers.delete(key);
        if (rooms.room(key) && expiresAt > now()) { arm(); return; } // Clock skew: not yet.
        expireRooms();
      }, Math.max(0, Math.min(2_147_483_647, expiresAt - now())));
      timer.unref?.();
      roomTimers.set(key, timer);
    };
    arm();
  }

  function leaveRoom(socket) {
    const state = roomBySocket.get(socket.id);
    if (!state) return;
    roomBySocket.delete(socket.id);
    // Compare socket IDs: a newer socket of the same account may own the seat now.
    if (!rooms.detach(state.key, state.userId, socket.id)) return;
    const peerId = rooms.peerSocket(state.key, state.userId);
    const peerState = peerId && roomBySocket.get(peerId);
    if (peerState?.key === state.key) {
      io.to(peerId).emit("roompeer", { callId: peerState.callId, name: state.name, present: false });
    }
  }

  async function joinRoom(socket, data) {
    const callId = data?.callId;
    const resume = typeof data?.resume === "string" && data.resume.length <= 64 ? data.resume : undefined;
    if (!isCallId(callId) || !await isEligible(socket) || !socket.connected) return { ok: false, reason: "unavailable" };
    // Everything below is synchronous, so seat claims cannot interleave.
    const user = userOf(socket);
    const current = roomBySocket.get(socket.id);
    if (current && current.callId !== callId) return { ok: false, reason: "unavailable" };
    const seat = rooms.claim(callId, user);
    if (!seat) return { ok: false, reason: "unavailable" };
    if (current?.key === seat.key) {
      return { ok: true, role: seat.role, expiresAt: seat.expiresAt, peer: seat.peer, resume: current.resume };
    }
    const holderId = rooms.seatSocket(seat.key, user.id);
    const holder = holderId && holderId !== socket.id ? roomBySocket.get(holderId) : null;
    // A seat held by a socket that is gone, or by this tab's earlier socket
    // (proven by its resume token), can be taken over. Another tab is busy.
    const replace = Boolean(holderId) && (!liveSocket(holderId) || sameToken(resume, holder?.resume));
    if (!rooms.attach(seat.key, user.id, socket.id, { replace })) return { ok: false, reason: "busy" };
    if (holderId && holderId !== socket.id) {
      roomBySocket.delete(holderId);
      const stale = bySocket.get(holderId);
      if (stale) finish(stale);
      if (holder) io.to(holderId).emit("roomclosed", { callId: holder.callId, reason: "replaced" });
    }
    const name = typeof user.username === "string" ? user.username.slice(0, 100) : "";
    const state = { key: seat.key, userId: user.id, callId, role: seat.role, name, resume: randomBytes(16).toString("base64url") };
    roomBySocket.set(socket.id, state);
    watchExpiry(seat.key, seat.expiresAt);
    const peerId = rooms.peerSocket(seat.key, user.id);
    const peerState = peerId && roomBySocket.get(peerId);
    const peerPresent = Boolean(peerState?.key === seat.key && liveSocket(peerId));
    if (peerPresent) io.to(peerId).emit("roompeer", { callId: peerState.callId, name: state.name, present: true });
    return {
      ok: true, role: seat.role, expiresAt: seat.expiresAt,
      peer: seat.peer && { name: seat.peer.name, present: peerPresent }, resume: state.resume,
    };
  }

  async function ringRoom(socket, data, reply) {
    const { room, signalData, callId } = data;
    const refuse = reason => reply({ ok: false, reason });
    if (typeof callId !== "string" || callId.length < 1 || callId.length > 100 || !signalData || !isCallId(room)) {
      return refuse("unavailable");
    }
    const resolve = () => {
      const state = roomBySocket.get(socket.id);
      if (!state || state.callId !== room) return { reason: "unavailable" };
      const info = rooms.room(state.key);
      if (!info) return { reason: "unavailable" };
      if (state.role !== "guest") return { reason: "host_answers" };
      const peerId = rooms.peerSocket(state.key, state.userId);
      const recipient = liveSocket(peerId);
      if (!recipient || roomBySocket.get(peerId)?.key !== state.key) return { reason: "peer_absent" };
      return { state, info, recipient };
    };
    const first = resolve();
    if (first.reason) return refuse(first.reason);
    if (!await isEligible(socket) || !await isEligible(first.recipient)) return refuse("unavailable");
    // Re-resolve after the awaits: seats can move while eligibility is checked.
    const { reason, state, info, recipient } = resolve();
    if (reason) return refuse(reason);
    if (recipient !== first.recipient || !socket.connected) return refuse("peer_absent");
    if (bySocket.has(socket.id) || bySocket.has(recipient.id)) return refuse("busy");
    const shared = getSharedDeadline(socket, recipient);
    if (shared !== undefined && (!Number.isSafeInteger(shared) || shared <= now())) return refuse("unavailable");
    const expiresAt = shared === undefined ? info.expiresAt : Math.min(shared, info.expiresAt);
    if (expiresAt <= now()) return refuse("unavailable");
    const call = {
      id: callId, caller: socket.id, callee: recipient.id, answered: false, expiresAt,
      room: state.key, hostUserId: info.hostId, guestUserId: state.userId,
    };
    call.offerTimer = setTimeout(() => finish(call, expired(call) ? "expired" : undefined), offerTimeoutMs);
    call.offerTimer.unref?.();
    bySocket.set(call.caller, call);
    bySocket.set(call.callee, call);
    startDeadlineTimer(call);
    const recipientState = roomBySocket.get(recipient.id);
    // The name comes from the account, not the client, so "Admit <name>" can be trusted.
    io.to(call.callee).emit("calluser", {
      callId, signal: signalData, from: call.caller, name: state.name, expiresAt, room: recipientState.callId,
    });
    reply({ ok: true, expiresAt });
  }

  io.on("connection", (socket) => {
    socket.emit("me", socket.id);
    socket.on("disconnect", () => {
      end(socket, bySocket.get(socket.id)?.id);
      if (rooms) leaveRoom(socket);
      joinFailures.delete(socket.id);
    });
    socket.on("endcall", (data) => end(socket, data?.callId, data?.disposition==="hangup"));

    if (rooms) {
      socket.on("joinroom", async (data, ack) => {
        const reply = typeof ack === "function" ? ack : () => {};
        let result;
        try { result = await joinRoom(socket, data); } catch { result = { ok: false, reason: "unavailable" }; }
        reply(result);
        // A socket that already left has had its count cleared; recording it again would leak the entry.
        if (result.ok || !socket.connected) return;
        const failures = (joinFailures.get(socket.id) ?? 0) + 1;
        joinFailures.set(socket.id, failures);
        if (failures >= maxJoinFailures) socket.disconnect(true);
      });
    }

    socket.on("calluser", async (data, ack) => {
      const reply = typeof ack === "function" ? ack : () => {};
      if (rooms && data && typeof data === "object" && data.room !== undefined) {
        try { await ringRoom(socket, data, reply); } catch { reply({ ok: false, reason: "unavailable" }); }
        return;
      }
      const { userToCall, signalData, name, callId } = data ?? {};
      const recipient = typeof userToCall === "string" && io.sockets.sockets.get(userToCall);
      if (typeof callId !== "string" || callId.length < 1 || callId.length > 100 ||
          typeof userToCall !== "string" || userToCall === socket.id ||
          // Sockets in a call link are reachable only through that link.
          roomBySocket.has(socket.id) || roomBySocket.has(userToCall) ||
          !signalData || !recipient || !await isEligible(socket) || !await isEligible(recipient) ||
          !socket.connected || !recipient.connected ||
          roomBySocket.has(socket.id) || roomBySocket.has(userToCall) || // Recheck after the awaits.
          bySocket.has(socket.id) || bySocket.has(userToCall)) {
        reply({ ok: false });
        return;
      }
      const expiresAt = getSharedDeadline(socket, recipient);
      if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= now())) {
        reply({ ok: false });
        return;
      }
      const call = { id: callId, caller: socket.id, callee: userToCall, answered: false, expiresAt };
      const deadline = expiresAt === undefined ? {} : { expiresAt };
      call.offerTimer = setTimeout(() => finish(call, expired(call) ? "expired" : undefined), offerTimeoutMs);
      call.offerTimer.unref?.();
      bySocket.set(call.caller, call);
      bySocket.set(call.callee, call);
      startDeadlineTimer(call);
      io.to(call.callee).emit("calluser", {
        callId, signal: signalData, from: call.caller,
        name: typeof name === "string" ? name.slice(0, 100) : "", ...deadline,
      });
      reply({ ok: true, ...deadline });
    });

    socket.on("answercall", (data) => {
      const call = bySocket.get(socket.id);
      if (!call || call.callee !== socket.id || data?.callId !== call.id ||
          !data.signal || call.answered) return;
      if (expired(call)) { finish(call, "expired"); return; }
      call.answered = true;
      clearTimeout(call.offerTimer);
      try { onCallAccepted?.(call, io.sockets.sockets.get(call.caller), socket); } catch { /* Keep calling available. */ }
      io.to(call.caller).emit("callaccepted", {
        callId: call.id, signal: data.signal, ...(call.expiresAt !== undefined && { expiresAt: call.expiresAt }),
      });
    });
  });

  return {
    // Host-only close for DELETE /videomeet/calls/:callId. True -> 204, false -> 404.
    closeRoom(callId, userId) {
      const closed = rooms?.revoke(callId, userId);
      if (!closed) return false;
      closeSockets(closed.key, "ended");
      return true;
    },
    expireRooms,
    dispose() {
      for (const timer of roomTimers.values()) clearTimeout(timer);
      roomTimers.clear();
    },
  };
}
