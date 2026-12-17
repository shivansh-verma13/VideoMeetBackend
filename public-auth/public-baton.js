import {createHmac, randomBytes} from "node:crypto";

const HOST = "global.turn.getbaton.io";
export const BATON_MAX_BYTES = 100_000_000_000;
const FRESH_MS = 15 * 60_000;
const MIN_LEASE_MS = 5 * 60_000;

const MAX_ATTESTATION_MS=31*24*60*60_000;
function isVerifiedSigner({project,secret,approvedPublicNoCard,verifiedLiveStop}) {
  return approvedPublicNoCard===true && verifiedLiveStop===true &&
    /^p_[A-Za-z0-9_-]{3,80}\.[1-9][0-9]{0,8}$/.test(project ?? "") &&
    typeof secret==="string" && /^[\x21-\x7e]{24,512}$/.test(secret);
}
function batonLease({project,secret,expiresAt}) {
  // Provider-visible username does not contain any account or meeting identifier.
  const username=`${expiresAt / 1000}:${project}:${randomBytes(16).toString("hex")}`;
  return {
    expiresAt,iceTransportPolicy:"relay",iceServers:[{
      urls:[`turn:${HOST}:3478?transport=udp`,`turn:${HOST}:3478?transport=tcp`,`turns:${HOST}:443?transport=tcp`],
      username,credential:createHmac("sha1",secret).update(username).digest("base64"),
    }],
  };
}

/** Adapter requires a fresh independently observed snapshot because Baton does
 * not document a machine-readable usage endpoint. Never estimate usage as zero.
 */
export function createPublicBaton({project, secret, approvedPublicNoCard, verifiedLiveStop, snapshot, now = Date.now}) {
  const fail = () => Error("Public Baton relay not verified");
  if (!isVerifiedSigner({project,secret,approvedPublicNoCard,verifiedLiveStop})
      || !snapshot || snapshot.project !== project || snapshot.plan !== "FREE"
      || snapshot.limitBytes !== BATON_MAX_BYTES || !Number.isSafeInteger(snapshot.usedBytes)
      || snapshot.usedBytes < 0 || !Number.isSafeInteger(snapshot.observedAt)) {
    throw fail();
  }
  const end = snapshot.observedAt + FRESH_MS;
  const availableBytes = Math.max(0, BATON_MAX_BYTES - snapshot.usedBytes);
  const isAvailable = () => snapshot.observedAt <= now() && now() + MIN_LEASE_MS <= end;
  return {
    isAvailable,
    async readUsage() {
      if (!isAvailable()) throw fail();
      return {hardCapVerified:true, availableBytes};
    },
    async issue({ttlMs}) {
      if (!isAvailable() || !Number.isSafeInteger(ttlMs) || ttlMs < MIN_LEASE_MS || ttlMs > 600_000) throw fail();
      const expiresAt = Math.floor(Math.min(end, now() + ttlMs) / 1000) * 1000;
      if (expiresAt - now() < MIN_LEASE_MS - 1000) throw fail();
      return batonLease({project,secret,expiresAt});
    },
  };
}


// This explicitly separate mode trusts the documented vendor hard cap, not a
// guessed balance. A verified isolated Free account and time-bounded operator
// attestation are mandatory. There is no automatic upgrade or alternate relay.
export function createProviderCappedPublicBaton({
  project,secret,approvedPublicNoCard,verifiedLiveStop,verifiedNoChargeHardCap,verifiedUntil,now=Date.now,
}) {
  const fail=()=>Error("Public capped relay not verified");
  if (!isVerifiedSigner({project,secret,approvedPublicNoCard,verifiedLiveStop}) ||
      verifiedNoChargeHardCap!==true || !Number.isSafeInteger(verifiedUntil) ||
      verifiedUntil<=now() || verifiedUntil>now()+MAX_ATTESTATION_MS) throw fail();
  const isAvailable=()=>now()+MIN_LEASE_MS<=verifiedUntil;
  return {
    isAvailable,
    async readUsage() {
      if (!isAvailable()) throw fail();
      return {hardCapVerified:true,providerManagedQuota:true};
    },
    async issue({ttlMs}) {
      if (!isAvailable() || !Number.isSafeInteger(ttlMs) || ttlMs<MIN_LEASE_MS || ttlMs>600_000) throw fail();
      const expiresAt=Math.floor(Math.min(verifiedUntil,now()+ttlMs)/1000)*1000;
      if (expiresAt-now()<MIN_LEASE_MS-1000) throw fail();
      return batonLease({project,secret,expiresAt});
    },
  };
}
