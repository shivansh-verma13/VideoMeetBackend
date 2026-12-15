import {randomUUID} from "node:crypto";

const FREE_MAX_BYTES = 500_000_000;
const STANDARD_TURN = [
  "turn:standard.relay.metered.ca:80",
  "turn:standard.relay.metered.ca:80?transport=tcp",
  "turn:standard.relay.metered.ca:443",
  "turns:standard.relay.metered.ca:443?transport=tcp",
];

/** Only configure for the confirmed no-charge free account. No live calls in tests. */
export function createMeteredBeta({app, key, confirmedFree = false, fetchImpl = fetch, now = Date.now}) {
  if (!confirmedFree || !/^[a-z0-9-]{1,63}$/.test(app ?? "") || typeof key !== "string" || !key) {
    throw Error("Verified free Metered configuration required");
  }
  const call = async (path, json) => {
    const url = new URL(`https://${app}.metered.live/api/v1/turn/${path}`);
    url.searchParams.set("secretKey", key);
    try {
      const response = await fetchImpl(url, {
        redirect:"error", signal:AbortSignal.timeout(5000),
        ...(json ? {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(json)} : {}),
      });
      if (response.status !== 200) throw Error("Unsuccessful response");
      return await response.json();
    } catch {
      // Never propagate provider responses or a URL containing the key.
      throw Error("Metered beta relay request failed");
    }
  };
  return {
    async readUsage() {
      const {quotaInGB, usageInGB, overageInGB} = await call("current_usage");
      if (!Number.isFinite(quotaInGB) || quotaInGB <= 0
          || !Number.isFinite(usageInGB) || usageInGB < 0 || overageInGB !== 0
          || quotaInGB * 1e9 > FREE_MAX_BYTES) throw Error("Free relay quota could not be confirmed");
      return {availableBytes: Math.max(0, Math.floor(quotaInGB * 1e9 - usageInGB * 1e9)), hardCapVerified:true};
    },
    async issue({ttlMs}) {
      const ttl = Math.floor(ttlMs / 1000);
      if (ttl < 600) throw Error("Relay lease too short");
      const result = await call("credential", {expiryInSeconds:ttl,label:`videomeet-beta-${randomUUID()}`});
      if (typeof result.username !== "string" || !result.username
          || typeof result.password !== "string" || !result.password || result.expiryInSeconds !== ttl) {
        throw Error("Invalid relay credential");
      }
      return {
        iceTransportPolicy:"relay",
        iceServers:[{urls:STANDARD_TURN.slice(),username:result.username,credential:result.password}],
        readyAt:now()+120_000,
      };
    },
  };
}
