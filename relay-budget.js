/**
 * Private single-instance beta policy. Provider usage includes ingress + egress.
 * A live adapter must enforce a provider-side hard cap and reserve/revoke across
 * restarts before this policy is wired to a hosting environment.
 */
export function createRelayBudget({
  isInvited, readUsage, issue, now = Date.now,
  ttlMs = 60 * 60 * 1000, headroomBytes, reservationBytes, maxActive = 2,
}) {
  if (![isInvited, readUsage, issue].every(fn => typeof fn === "function")
      || ![ttlMs, headroomBytes, reservationBytes, maxActive].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new TypeError("Invalid relay budget configuration");
  }
  const active = new Map();
  let busy = false;
  const fail = (status, code) => ({status, code});
  return async (user) => {
    if (!user?.id) return fail(401, "sign_in_required");
    if (busy) return fail(429, "try_again");
    busy = true;
    try {
      if ((await isInvited(user.id)) !== true) return fail(403, "invite_required");
      const current = now();
      for (const [id, entry] of active) if (entry.expiresAt <= current) active.delete(id);
      const prior = active.get(user.id);
      // Avoid returning a nearly expired lease that could cut a new call short.
      if (prior) {
        if (!prior.config) return fail(503, "relay_unavailable");
        if (prior.expiresAt - current < ttlMs / 2) return fail(429, "wait_for_relay_refresh");
        return {status: 200, config: prior.config, expiresAt: prior.expiresAt};
      }
      if (active.size >= maxActive) return fail(429, "beta_at_capacity");
      const usage = await readUsage();
      if (usage?.hardCapVerified !== true
          || !Number.isSafeInteger(usage?.availableBytes) || usage.availableBytes < 0) {
        return fail(503, "relay_unavailable");
      }
      if (usage.availableBytes < headroomBytes + reservationBytes * (active.size + 1)) {
        return fail(503, "beta_data_limit");
      }
      // Reserve before issuing: a timed-out provider request might have succeeded.
      const entry = {expiresAt: current + ttlMs, config: null};
      active.set(user.id, entry);
      const config = await issue({ ttlMs });
      if (config?.iceTransportPolicy !== "relay" || !Array.isArray(config.iceServers)
          || !config.iceServers.length) return fail(503, "relay_unavailable");
      entry.config = config;
      return {status: 200, config, expiresAt: entry.expiresAt};
    } catch {
      return fail(503, "relay_unavailable");
    } finally {
      busy = false;
    }
  };
}
