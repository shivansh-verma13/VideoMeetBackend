import {createHmac} from "node:crypto";

const ORIGIN = "https://videomeet-baton-private-test.onrender.com";
const HOST = "global.turn.getbaton.io";
const CAP = 100_000_000_000;
const MAX_WINDOW = 10 * 60_000;
const MAX_SNAPSHOT_AGE = 15 * 60_000;
const HEADROOM = 150_000_000;

export function privateBatonSettings(env, now = Date.now()) {
  const fail = () => { throw Error("Private Baton isolation, usage or fixture checks failed."); };
  const origin = env.STAGING_ORIGIN;
  if (env.RENDER !== "true" || origin !== ORIGIN || env.RENDER_EXTERNAL_URL !== origin) fail();
  if (Object.entries(env).some(([name,value]) => value && (
    name === "STAGING_RELAY_ICE_JSON" || name === "STAGING_ENABLE_LIVE_MEDIA" || name.startsWith("VIDEOMEET_BETA_") ||
    name === "VIDEOMEET_INVITE_BETA" || name.endsWith("_MONGODB_URI") || name.startsWith("VIDEOMEET_AUTH_")
  ))) fail();
  if (env.BATON_PRIVATE_ENABLED !== "true" || env.BATON_PRIVATE_FREE_VERIFIED !== "true") fail();
  const expiry = Math.floor(Date.parse(env.STAGING_EXPIRES_AT)/1000)*1000;
  const hashes = [env.STAGING_HOST_HASH,env.STAGING_GUEST_HASH];
  if (!(expiry >= now+60_000 && expiry <= now+MAX_WINDOW) ||
      hashes.some(hash=>!(/^[a-f0-9]{64}$/.test(hash ?? ""))) || hashes[0] === hashes[1]) fail();
  const project = env.BATON_PRIVATE_PROJECT;
  const secret = env.BATON_PRIVATE_SECRET;
  if (!/^p_[A-Za-z0-9_-]{3,80}\.[1-9][0-9]{0,8}$/.test(project ?? "") ||
      typeof secret !== "string" || !/^[\x21-\x7e]{24,512}$/.test(secret)) fail();
  let usage, fixtures;
  try {
    usage = JSON.parse(env.BATON_PRIVATE_USAGE_JSON ?? "null");
    fixtures = JSON.parse(env.BATON_PRIVATE_FIXTURES_JSON ?? "null");
  } catch { fail(); }
  if (!usage || usage.project !== project || usage.plan !== "FREE" || usage.limitBytes !== CAP ||
      !Number.isSafeInteger(usage.usedBytes) || usage.usedBytes < 0 || CAP-usage.usedBytes < HEADROOM ||
      !Number.isSafeInteger(usage.observedAt) || usage.observedAt > now || expiry > usage.observedAt+MAX_SNAPSHOT_AGE) fail();
  if (!Array.isArray(fixtures) || fixtures.length !== 2 ||
      fixtures.some(x=>typeof x?.username !== "string" || !/^baton-test-(laptop|phone)$/.test(x.username) ||
        typeof x?.scrypt !== "string" || !/^[a-f0-9]{32}:[a-f0-9]{128}$/.test(x.scrypt)) ||
      new Set(fixtures.map(x=>x.username)).size !== 2) fail();
  return {origin, expiry, hashes, project, secret, fixtures};
}

export function privateBatonRelay({expiry,project,secret,fixtures},now=Date.now) {
  const ids=new Set(fixtures.map(x=>"local:"+x.username));
  const checkedOut=new Set();
  return {
    betaCanSignal:id=>now()<expiry && checkedOut.has(id),
    relayBudget:async user=>{
      if (!user?.id) return {status:401,code:"sign_in_required"};
      if (!ids.has(user.id)) return {status:403,code:"invite_required"};
      if (now()+30_000 >= expiry) return {status:503,code:"relay_unavailable"};
      // Deterministically one credential per fictional identity for this exact hard
      // deadline (including process restart); provider sees no username or raw ID.
      const nonce=createHmac("sha256",secret).update(JSON.stringify([expiry,user.id])).digest("hex").slice(0,32);
      const username=`${expiry/1000}:${project}:${nonce}`;
      const credential=createHmac("sha1",secret).update(username).digest("base64");
      checkedOut.add(user.id);
      return {
        status:200,expiresAt:expiry,config:{
          iceTransportPolicy:"relay",iceServers:[{
            urls:[`turn:${HOST}:3478?transport=udp`,`turn:${HOST}:3478?transport=tcp`,`turns:${HOST}:443?transport=tcp`],
            username,credential,
          }],
        },
      };
    },
  };
}
