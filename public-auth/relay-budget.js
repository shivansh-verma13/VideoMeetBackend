/**
 * Private beta policy; supply a shared ledger for restart-safe issuance. Provider usage includes ingress + egress.
 * A live adapter must enforce a provider-side hard cap and reserve/revoke across
 * restarts before this policy is wired to a hosting environment.
 */
export function createRelayBudget({
  isInvited, readUsage, issue, ledger, now = Date.now,
  ttlMs = 60 * 60 * 1000, headroomBytes, reservationBytes, maxActive = 2,
  issueWindowMs = 60_000, allowProviderManagedQuota=false,
}) {
  if (![isInvited, readUsage, issue].every(fn => typeof fn === "function")
      || ![ttlMs, headroomBytes, reservationBytes, maxActive, issueWindowMs].every(n => Number.isSafeInteger(n) && n > 0)
      || maxActive > 100 || ttlMs + issueWindowMs > 86_400_000
      || (allowProviderManagedQuota && !ledger)
      || (ledger && typeof ledger.reserve !== "function")) {
    throw new TypeError("Invalid relay budget configuration");
  }
  const active = new Map();
  let busy = false;
  const deliver = ({config, expiresAt}) => {
    const { readyAt, expiresAt: _providerExpiry, ...iceConfig } = config;
    return {status:200, config:iceConfig, expiresAt, ...(readyAt ? {readyAt} : {})};
  };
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
        return deliver(prior);
      }
      if (!ledger && active.size >= maxActive) return fail(429, "beta_at_capacity");
      const usage = await readUsage();
      const providerManaged=allowProviderManagedQuota===true && usage?.providerManagedQuota===true;
      if (usage?.hardCapVerified !== true
          || (!providerManaged && (!Number.isSafeInteger(usage?.availableBytes) || usage.availableBytes < 0))) {
        return fail(503, "relay_unavailable");
      }
      const affordable = providerManaged ? maxActive : Math.floor((usage.availableBytes - headroomBytes) / reservationBytes);
      if (affordable < (ledger ? 1 : active.size + 1)) {
        return fail(503, "beta_data_limit");
      }
      // Reserve before issuing: a timed-out provider request might have succeeded.
      // A live provider adapter must bound issuance delay to issueWindowMs.
      if (ledger && await ledger.reserve({
        userId: user.id, slots: Math.min(maxActive, affordable), holdMs: ttlMs + issueWindowMs,
      }) !== true) return fail(429, "beta_at_capacity");
      const entry = {expiresAt: current + ttlMs, config: null};
      active.set(user.id, entry);
      const config = await issue({ ttlMs });
      if (config?.iceTransportPolicy !== "relay" || !Array.isArray(config.iceServers)
          || !config.iceServers.length) return fail(503, "relay_unavailable");
      if (config.expiresAt !== undefined) {
        if (!Number.isSafeInteger(config.expiresAt) || config.expiresAt <= now()) return fail(503, "relay_unavailable");
        entry.expiresAt = Math.min(entry.expiresAt, config.expiresAt);
      }
      entry.config = config;
      return deliver(entry);
    } catch {
      return fail(503, "relay_unavailable");
    } finally {
      busy = false;
    }
  };
}
