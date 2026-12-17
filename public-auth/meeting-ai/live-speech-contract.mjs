// Private integration boundary; no HTTP route is registered here. Authentication,
// same-origin enforcement and the resolved call roster are supplied by the
// trusted signaling/session layer, not fields from the browser.
const id = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const valid = (o, keys) => o && typeof o === "object" && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o,k));
const windowMs = 5000;

export function createLiveSpeechContract({
  enabled = false, resolveCallScope, ledger, now = Date.now,
} = {}) {
  if (enabled !== true) return null;
  if (typeof resolveCallScope !== "function" || typeof ledger?.readConsent !== "function" ||
      typeof ledger?.appendSpeech !== "function") throw new TypeError("Trusted call and consent adapters are required");
  async function verified(user, {roomId,epoch}) {
    if (!id(user?.id) || !id(roomId) || !id(epoch)) return null;
    const lookup = () => resolveCallScope(user.id);
    const scope = await lookup();
    const match = s => s?.mode === "live" && id(s.tenantId) && s.roomId === roomId &&
      Array.isArray(s.roster) && s.roster.length === 2 && new Set(s.roster).size === 2 &&
      s.roster.every(id) && s.roster.includes(user.id) &&
      Number.isSafeInteger(s.callExpiresAt) && s.callExpiresAt > now();
    if (!match(scope)) return null;
    const principal = {tenantId:scope.tenantId,accountId:user.id};
    const state = await ledger.readConsent(principal,roomId);
    if (!state?.granted || !state.consented || state.epoch !== epoch) return null;
    const latest = await lookup();
    if (!match(latest) || latest.tenantId !== scope.tenantId ||
        latest.callExpiresAt !== scope.callExpiresAt ||
        !scope.roster.every(account => latest.roster.includes(account))) return null;
    return {principal,expiresAt:Math.min(latest.callExpiresAt,now()+windowMs)};
  }
  return {
    async lease(user, data) {
      if (!valid(data,["roomId","epoch"])) return null;
      const authorization = await verified(user,data);
      return authorization && {roomId:data.roomId,epoch:data.epoch,granted:true,
        allParticipants:true,expiresAt:authorization.expiresAt};
    },
    async append(user,data) {
      if (!valid(data,["roomId","epoch","streamId","ordinal","text"]) ||
          !id(data.streamId) || !Number.isSafeInteger(data.ordinal) || data.ordinal<0 || data.ordinal>=80 ||
          typeof data.text!=="string" || !data.text.trim() || data.text.length>1000) return null;
      const authorization = await verified(user,data);
      if (!authorization || authorization.expiresAt<=now()) return null;
      // The ledger's compare-and-swap checks consent and the epoch again
      // when it writes, so withdrawal/hangup invalidates queued segments.
      const receipt = await ledger.appendSpeech(authorization.principal,data);
      if (!receipt || !await verified(user,data)) return null;
      return {accepted:true,revision:receipt.revision};
    },
  };
}
