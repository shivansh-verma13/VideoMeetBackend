export function registerCallSignaling(io, { isEligible = () => true, offerTimeoutMs = 65_000 } = {}) {
  const bySocket = new Map();

  function end(socket, callId) {
    const call = bySocket.get(socket.id);
    if (!call || call.id !== callId) return;
    clearTimeout(call.timer);
    bySocket.delete(call.caller);
    bySocket.delete(call.callee);
    io.to(call.caller).emit("callended", { callId });
    io.to(call.callee).emit("callended", { callId });
  }

  io.on("connection", (socket) => {
    socket.emit("me", socket.id);
    socket.on("disconnect", () => end(socket, bySocket.get(socket.id)?.id));
    socket.on("endcall", (data) => end(socket, data?.callId));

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
      const call = { id: callId, caller: socket.id, callee: userToCall, answered: false };
      call.timer = setTimeout(() => end(socket, callId), offerTimeoutMs);
      call.timer.unref();
      bySocket.set(call.caller, call);
      bySocket.set(call.callee, call);
      io.to(call.callee).emit("calluser", {
        callId, signal: signalData, from: call.caller,
        name: typeof name === "string" ? name.slice(0, 100) : "",
      });
      reply({ ok: true });
    });

    socket.on("answercall", (data) => {
      const call = bySocket.get(socket.id);
      if (!call || call.callee !== socket.id || data?.callId !== call.id ||
          !data.signal || call.answered) return;
      call.answered = true;
      clearTimeout(call.timer);
      io.to(call.caller).emit("callaccepted", { callId: call.id, signal: data.signal });
    });
  });
}
