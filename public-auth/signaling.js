export function registerCallSignaling(io, {
  isEligible = () => true, getSharedDeadline = () => undefined, now = Date.now, offerTimeoutMs = 65_000, verifiedCallConsent, endApprovedReviewRecap,
} = {}) {
  const bySocket = new Map();
  const notifyConsent = (action, ...args) => {
    // A failed AI side channel never prevents a call from ending or opens transcript access.
    try { Promise.resolve(verifiedCallConsent?.[action](...args)).catch(()=>{}); }
    catch { /* Only the local consent rehearsal uses this optional side channel. */ }
  };

  function finish(call, reason, intentional = false) {
    if (bySocket.get(call.caller) !== call || bySocket.get(call.callee) !== call) return;
    clearTimeout(call.offerTimer);
    clearTimeout(call.deadlineTimer);
    bySocket.delete(call.caller);
    bySocket.delete(call.callee);
    if (intentional && call.answered && !reason && typeof endApprovedReviewRecap === "function") {
      try {
        Promise.resolve(endApprovedReviewRecap(call)).catch(()=>notifyConsent("ended",call));
      } catch { notifyConsent("ended",call); }
    } else notifyConsent("ended", call);
    const payload = { callId: call.id, ...(reason && { reason }) };
    io.to(call.caller).emit("callended", payload);
    io.to(call.callee).emit("callended", payload);
  }

  function end(socket, callId, intentional = false) {
    const call = bySocket.get(socket.id);
    if (call && call.id === callId) finish(call, expired(call) ? "expired" : undefined, intentional);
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

  io.on("connection", (socket) => {
    socket.emit("me", socket.id);
    socket.on("disconnect", () => end(socket, bySocket.get(socket.id)?.id));
    socket.on("endcall", (data) => end(socket, data?.callId, true));

    socket.on("calluser", async (data, ack) => {
      const { userToCall, signalData, name, callId } = data ?? {};
      const reply = typeof ack === "function" ? ack : () => {};
      const recipient = typeof userToCall === "string" && io.sockets.sockets.get(userToCall);
      if (typeof callId !== "string" || callId.length < 1 || callId.length > 100 ||
          typeof userToCall !== "string" || userToCall === socket.id ||
          !signalData || !recipient || !await isEligible(socket) || !await isEligible(recipient) ||
          !socket.connected || !recipient.connected ||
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
      const caller = io.sockets.sockets.get(call.caller);
      if (caller?.connected && socket.connected) notifyConsent("answered", call, caller, socket);
      clearTimeout(call.offerTimer);
      io.to(call.caller).emit("callaccepted", {
        callId: call.id, signal: data.signal, ...(call.expiresAt !== undefined && { expiresAt: call.expiresAt }),
      });
    });
  });
}
