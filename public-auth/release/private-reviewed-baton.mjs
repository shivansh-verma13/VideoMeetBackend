// Reuse the established private Baton credential issuer unchanged. The
// project and current capped free-tier observation are supplied out of band.
import {privateBatonRelay} from "./reviewed-baton-primitive.mjs";
const host="videomeet-ai-staging.onrender.com",origin="https://"+host,service="srv-dch86dmc6qcc73bsbqd0";
const names=new Set(["fictional-ai-host","fictional-ai-guest"]);
const cap=100_000_000_000,headroom=150_000_000;

export function openPrivateReviewedBaton({env,accounts,approvedFreeUsage,endsAt,reserveMediaWindow,now=Date.now}={}){
  if(env?.VIDEOMEET_PRIVATE_REVIEWED_RELAY!=="1")return null;
  const start=now(),project=env.VIDEOMEET_PRIVATE_REVIEWED_RELAY_PROJECT,secret=env.VIDEOMEET_PRIVATE_REVIEWED_RELAY_SECRET;
  const expiry=Math.floor(endsAt/1000)*1000;
  const usage=approvedFreeUsage;
  const live=()=>usage?.serviceId===service && usage?.origin===origin && usage?.project===project &&
    usage.plan==="FREE"&&usage.hardStop===true&&usage.noPaymentMethod===true&&usage.limitBytes===cap&&
    Number.isSafeInteger(usage.usedBytes)&&usage.usedBytes>=0&&cap-usage.usedBytes>=headroom&&
    Number.isSafeInteger(usage.observedAt)&&usage.observedAt<=start&&expiry<=usage.observedAt+900000&&
    now()>=start&&now()<expiry;
  if(env.RENDER!=="true"||env.RENDER_SERVICE_ID!==service||env.RENDER_EXTERNAL_URL!==origin||
    env.RENDER_EXTERNAL_HOSTNAME!==host||Object.keys(env).some(k=>env[k]&&/^VIDEOMEET_(PUBLIC|NETLIFY|INVITE|BETA|AUTH)_/.test(k))||
    !Number.isSafeInteger(start)||!Number.isSafeInteger(endsAt)||expiry<start+60000||expiry>start+900000||
    (expiry>start+300000&&typeof reserveMediaWindow!=="function")||
    !/^p_[A-Za-z0-9_-]{3,80}\.[1-9][0-9]{0,8}$/.test(project??"")||
    typeof secret!=="string"||!(/^[\x21-\x7e]{24,512}$/).test(secret)||!live()||
    !Array.isArray(accounts)||accounts.length!==2||new Set(accounts.map(a=>a?.id)).size!==2||
    new Set(accounts.map(a=>a?.username)).size!==2||accounts.some(a=>typeof a?.id!=="string"||!a.id||!names.has(a.username)))
    throw Error("Private reviewed relay is not approved and capped");
  const known=new Map(accounts.map(a=>[a.id,a.username]));
  const fixtures=accounts.map(({username})=>({username}));
  const validTarget=target=>Number.isSafeInteger(target)&&target>now()+30000&&
    target<=Math.min(expiry,now()+300000);
  return Object.freeze({project,
    async verifyPrivateRelay(request) {
      return live()&&request?.project===project&&validTarget(request.expiresAt);
    },
    async issueRelay({userId,username,expiresAt,signal}={}){
      if(signal?.aborted||!live()||known.get(userId)!==username||!names.has(username)||
          !validTarget(expiresAt))
        return {status:503,code:"relay_unavailable"};
      const cutoff=reserveMediaWindow ? await reserveMediaWindow(expiresAt) : expiry;
      if(signal?.aborted||!live()||!validTarget(cutoff)||cutoff>expiresAt)
        return {status:503,code:"relay_unavailable"};
      // The stored cutoff and stable fixture names reproduce the same two
      // credentials after a restart; they never mint a second media window.
      return privateBatonRelay({project,secret,expiry:cutoff,fixtures},now).relayBudget({id:"local:"+username});
    },
  });
}
