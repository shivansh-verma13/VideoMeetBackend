import { createRelayBudget } from "./relay-budget.js";
import { createPublicBaton, createProviderCappedPublicBaton } from "./public-baton.js";

const LEASE_MS = 10 * 60_000;
const PUBLIC_BUDGET_ID = "videomeet-public-pilot";

export function createPublicCallPilot({ provider, ledger, now = Date.now, allowProviderManagedQuota=false }) {
  if (!ledger || typeof ledger.reserve !== "function") throw Error("A durable public relay ledger is required");
  const users = new Map();
  const budget = createRelayBudget({
    ...provider, ledger, now, allowProviderManagedQuota, isInvited: async () => true,
    ttlMs: LEASE_MS, headroomBytes: 50_000_000, reservationBytes: 50_000_000, maxActive: 2,
  });
  const activeLeaseExpiresAt = userId => {
    const lease = users.get(userId);
    const time = now();
    return lease && lease.readyAt <= time && lease.expiresAt > time ? lease.expiresAt : null;
  };
  return {
    isAvailable: provider.isAvailable ?? (() => true),
    activeLeaseExpiresAt,
    canSignal: userId => activeLeaseExpiresAt(userId) !== null,
    async checkout(user, {consented = false} = {}) {
      if (!user?.id) return {status: 401, code: "sign_in_required"};
      if (!consented) return {status: 403, code: "live_consent_required"};
      if (provider.isAvailable && !provider.isAvailable()) return {status: 503, code: "relay_unavailable"};
      for (const [id, entry] of users) {
        if (entry.expiresAt <= now()) users.delete(id);
      }
      const result = await budget(user);
      if (result.status === 200) {
        users.set(user.id, {expiresAt: result.expiresAt, readyAt: result.readyAt ?? now()});
        return result;
      }
      const publicCode = {beta_at_capacity: "pilot_at_capacity", beta_data_limit: "pilot_data_limit"};
      return {...result, code: publicCode[result.code] ?? result.code};
    },
  };
}

export async function configurePublicCallPilot({env, config, authStore, now = Date.now}) {
  if (env.VIDEOMEET_PUBLIC_CALL_PILOT !== "true") return null;
  if (!config.auth?.secure || config.auth.mongoMode !== "public" || !authStore?.openPublicRelayLedger
      || env.VIDEOMEET_PUBLIC_RELAY_FREE_ISOLATED !== "true") {
    throw Error("Public pilot requires an independent verified zero-charge relay and public database");
  }
  const verifiedActiveCutoff = env.VIDEOMEET_PUBLIC_RELAY_ACTIVE_CUTOFF_VERIFIED === "true";
  if (env.VIDEOMEET_PUBLIC_RELAY_PROVIDER !== "baton") throw Error("Select the independently verified public Baton relay");
  const settings={
    now,
    project:env.VIDEOMEET_PUBLIC_RELAY_BATON_PROJECT, secret:env.VIDEOMEET_PUBLIC_RELAY_BATON_SECRET,
    approvedPublicNoCard:env.VIDEOMEET_PUBLIC_RELAY_BATON_APPROVED_PUBLIC_NOCARD==="true",
    verifiedLiveStop:verifiedActiveCutoff,
  };
  const mode=env.VIDEOMEET_PUBLIC_RELAY_BATON_MODE;
  const allowProviderManagedQuota=mode==="provider-capped";
  if (mode && !allowProviderManagedQuota && mode!=="observed-window") throw Error("Unrecognized public relay mode");
  if (allowProviderManagedQuota && env.VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT) throw Error("Select exactly one provider quota mode");
  const provider=allowProviderManagedQuota ? createProviderCappedPublicBaton({
    ...settings,verifiedNoChargeHardCap:env.VIDEOMEET_PUBLIC_RELAY_BATON_NO_CHARGE_HARD_CAP_VERIFIED==="true",
    verifiedUntil:Date.parse(env.VIDEOMEET_PUBLIC_RELAY_BATON_VERIFIED_UNTIL),
  }) : createPublicBaton({...settings,snapshot:JSON.parse(env.VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT ?? "null")});
  const usage=await provider.readUsage();
  if (usage.hardCapVerified!==true || (allowProviderManagedQuota
      ? usage.providerManagedQuota!==true : usage.availableBytes<150_000_000)) {
    throw Error("Public relay cannot safely admit two participants");
  }
  return createPublicCallPilot({provider, now, allowProviderManagedQuota, ledger: await authStore.openPublicRelayLedger(PUBLIC_BUDGET_ID)});
}
