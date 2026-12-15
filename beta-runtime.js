import {createMeteredBeta} from "./metered-beta.js";
import {createRelayBudget} from "./relay-budget.js";

export async function configureInviteBeta({env, config, authStore, fetchImpl}) {
  if (env.VIDEOMEET_INVITE_BETA !== "true") return {};
  if (!config.auth?.secure || !config.auth.mongoUri || config.auth.mongoMode === 'public' || !authStore?.openBetaLedger) {
    throw Error("Live beta requires HTTPS and the isolated Atlas store");
  }
  const ids = (env.VIDEOMEET_BETA_ACCOUNT_IDS ?? "").split(",").map(x => x.trim()).filter(Boolean);
  if (ids.length < 2 || ids.length > 4 || new Set(ids).size !== ids.length
      || ids.some(id => !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) {
    throw Error("Configure two to four existing VideoMeet account IDs for the beta");
  }
  const provider = createMeteredBeta({
    app:env.VIDEOMEET_BETA_METERED_APP, key:env.VIDEOMEET_BETA_METERED_KEY,
    confirmedFree:env.VIDEOMEET_BETA_VERIFIED_NO_CHARGE === "true", fetchImpl,
  });
  // Size for a small initial beta and stop issuing before the plan is exhausted.
  const isInvited = async id => ids.includes(id);
  const ledger = await authStore.openBetaLedger("videomeet-metered-beta");
  return {
    betaCanSignal:isInvited,
    relayBudget:createRelayBudget({
      ...provider, isInvited, ledger,
      ttlMs:30 * 60_000,
      headroomBytes:50_000_000, reservationBytes:50_000_000, maxActive:2,
    }),
  };
}
