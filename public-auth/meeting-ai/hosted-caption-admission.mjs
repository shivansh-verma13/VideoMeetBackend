// Standalone admission guard for a future, separate hosted fictional caption review.
// This module does not grant the existing fixture permit or register any route.
import {isPrivateReviewedRenderIngress} from "../release/private-render-reviewed-ingress.mjs";
import {PRIVATE_AI_ORIGIN} from "./private-staging-policy.js";

const renderServiceId = "srv-dch86dmc6qcc73bsbqd0";
const renderHost = new URL(PRIVATE_AI_ORIGIN).host;
const reviewLimitMs = 15 * 60_000;
const callLimitMs = 5 * 60_000;
const fictionalUsers = new Set(["fictional-ai-host","fictional-ai-guest"]);
const validId = value=>typeof value==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const conflicts = key => ["VIDEOMEET_PUBLIC_","VIDEOMEET_NETLIFY_","VIDEOMEET_BETA_","VIDEOMEET_AUTH_",
  "VIDEOMEET_INVITE_"].some(prefix=>key.startsWith(prefix));
const issued = new WeakSet();
const invalid = ()=>Error("Invalid isolated hosted caption review configuration");

export const isHostedCaptionAdmission = value => issued.has(value);

export function createHostedCaptionAdmission({env={},fictionalAccounts,readTrustedCall,now=Date.now,loopbackOrigin,hostedIngress}={}) {
  if (env.VIDEOMEET_AI_HOSTED_CAPTIONS!=="true") return null;
  const parsedExpiry=env.VIDEOMEET_AI_HOSTED_CAPTIONS_EXPIRES_MS;
  const reviewEnds=typeof parsedExpiry==="string" && /^\d{13}$/.test(parsedExpiry) ? Number(parsedExpiry) : NaN;
  const started=now();
  if (env.RENDER!=="true" || env.RENDER_SERVICE_ID!==renderServiceId ||
      env.RENDER_EXTERNAL_HOSTNAME!==renderHost || env.RENDER_EXTERNAL_URL!==PRIVATE_AI_ORIGIN ||
      !Number.isSafeInteger(started) || !Number.isSafeInteger(reviewEnds) ||
      reviewEnds<=started || reviewEnds>started+reviewLimitMs ||
      Object.keys(env).some(key=>env[key] && conflicts(key)) ||
      typeof readTrustedCall!=="function" || !Array.isArray(fictionalAccounts) || fictionalAccounts.length!==2) {
    throw invalid();
  }
  if (hostedIngress!==undefined && (loopbackOrigin!==undefined || !isPrivateReviewedRenderIngress(hostedIngress) ||
      reviewEnds>hostedIngress.endsAt || !hostedIngress.active()))throw invalid();
  if (loopbackOrigin!==undefined) {
    let local;
    try {local=new URL(loopbackOrigin);} catch {throw invalid();}
    if(local.protocol!=="https:" || local.hostname!=="127.0.0.1" || !local.port ||
      local.origin!==loopbackOrigin)throw invalid();
  }
  const allowedOrigin=loopbackOrigin??PRIVATE_AI_ORIGIN;
  const allowedHost=new URL(allowedOrigin).host;
  // The caller must supply these two records from the dedicated, disposable
  // fictional auth store. Never populate this map from browser input.
  const accounts = new Map();
  for (const account of fictionalAccounts) {
    if (!validId(account?.id) || !fictionalUsers.has(account.username) ||
        accounts.has(account.id) || [...accounts.values()].includes(account.username)) throw invalid();
    accounts.set(account.id,account.username);
  }
  const alive = ()=>{
    const time=now();
    return Number.isSafeInteger(time) && started<=time && time<reviewEnds;
  };
  function admit(req,user){
    // Consume observed TLS, never client-controlled forwarding headers. Render's
    // HTTP hop is not sufficient until a separately validated ingress adapter exists.
    return alive() && (hostedIngress ? hostedIngress.browserMutation(req) : req?.socket?.encrypted===true &&
      (!loopbackOrigin || (req.socket.localAddress==="127.0.0.1" && req.socket.remoteAddress==="127.0.0.1")) &&
      req.headers?.host===allowedHost && req.headers.origin===allowedOrigin &&
      req.headers["sec-fetch-site"]==="same-origin") &&
      validId(user?.id) && accounts.get(user.id)===user.username;
  }
  async function verifyScope(req,user,expected,needsConsent){
    if (!admit(req,user) || !validId(expected?.callId) || !validId(expected?.roomId) ||
        !validId(expected?.epoch) || (expected.revision!==undefined &&
          (!Number.isSafeInteger(expected.revision) || expected.revision<0))) return false;
    // Capture request intent before awaiting trusted signaling state; no caller
    // supplies that state or the roster. Never return a reusable bearer grant.
    const accountId=user.id;
    const {callId,roomId,epoch,revision}=expected;
    try {
      const state=await readTrustedCall(accountId);
      const time=now();
      const admitted=admit(req,user) && user.id===accountId && state?.phase==="answered" &&
        state.callId===callId && state.roomId===roomId && state.epoch===epoch &&
        (revision===undefined || state.revision===revision) &&
        state.fictional===true && (!needsConsent || (state.granted===true && state.allParticipants===true)) &&
        Array.isArray(state.roster) && state.roster.length===2 && new Set(state.roster).size===2 &&
        state.roster.includes(accountId) && state.roster.every(id=>accounts.has(id)) &&
        Number.isSafeInteger(state.answeredAt) && Number.isSafeInteger(state.expiresAt) &&
        state.answeredAt>=started && state.answeredAt<=time && state.expiresAt>time &&
        state.expiresAt<=state.answeredAt+callLimitMs && state.expiresAt<=reviewEnds;
      return admitted ? {writeDeadline:state.expiresAt} : null;
    } catch { return false; }
  }
  const policy=Object.freeze({admit,reviewEnds,
    authorize:async(req,user,expected)=>Boolean(await verifyScope(req,user,expected,true)),
    authorizeReviewedWrite:(req,user,expected)=>verifyScope(req,user,expected,true),
    // Bootstrap or withdraw one's own consent only; this cannot grant speech access.
    canChangeOwnConsent:async(req,user,expected)=>Boolean(await verifyScope(req,user,expected,false)),
  });
  issued.add(policy);
  return policy;
}
