import {PRIVATE_AI_ORIGIN} from "../meeting-ai/private-staging-policy.js";
import {createSyntheticTranscriptEntry} from "../meeting-ai/synthetic-transcript-entry.mjs";

const serviceId="srv-dch86dmc6qcc73bsbqd0";
const maxMs=10*60*1000;
const flag="VIDEOMEET_PRIVATE_SYNTHETIC_REHEARSAL";
const cutoff="VIDEOMEET_PRIVATE_SYNTHETIC_EXPIRES_AT";

export function privateSyntheticConfig(env,now=Date.now()){
  if(env?.[flag]!=="true")return null;
  if(env.RENDER_EXTERNAL_URL!==PRIVATE_AI_ORIGIN||env.RENDER_SERVICE_ID!==serviceId||
      env.RENDER_SERVICE_NAME!=="videomeet-ai-staging")throw Error("Wrong private synthetic service");
  const disallowed=Object.keys(env).some(key=>env[key]&&(
    /^(?:VIDEOMEET_(?:PUBLIC_|AUTH_|NETLIFY_|BETA_|AI_|STAGING_|RELAY_)|NOTES_REVIEW_|TURN_)/.test(key)||
    key==="VIDEOMEET_INVITE_BETA"));
  if(disallowed)throw Error("Synthetic review cannot share another launch profile");
  const expiresAt=Number(env[cutoff]);
  if(!/^\d{13}$/.test(env[cutoff]??"")||!Number.isSafeInteger(now)||expiresAt<=now||
      expiresAt-now>maxMs)throw Error("Invalid synthetic review deadline");
  return Object.freeze({mode:"private-synthetic-review",origin:PRIVATE_AI_ORIGIN,expiresAt});
}

// Unmounted composition boundary; it neither reads process.env nor opens a
// listener. The trusted controller supplies a scope and a revoking close
// operation. An eventual HTTP handler must authenticate the session and pass
// origin/session separately from the parsed body. This only exposes reveal.
export async function openPrivateSyntheticLane({env,openScope,now=Date.now,schedule=setTimeout,cancel=clearTimeout}={}){
  const config=privateSyntheticConfig(env,now());
  if(!config)return null;
  if(typeof openScope!=="function")throw Error("Trusted synthetic call controller required");
  const owned=await openScope(config);
  let timer,closing;
  const close=()=>{
    if(!closing){cancel(timer);closing=Promise.resolve().then(()=>owned.close());}
    return closing;
  };
  if(typeof owned?.close!=="function")throw Error("Synthetic scope requires teardown");
  try{
    const scope=owned.scope,expiresAt=scope?.expiresAt;
    if(!Number.isSafeInteger(expiresAt)||expiresAt>config.expiresAt||expiresAt<=now())throw Error("Synthetic scope must expire inside the rehearsal");
    const reveal=createSyntheticTranscriptEntry({mode:config.mode,scope,ledger:owned.ledger,now});
    if(!reveal)throw Error("Invalid synthetic scope");
    async function invoke(request){
      if(closing||now()>=expiresAt)return null;
      const response=await reveal(request);
      return !closing&&now()<expiresAt?response:null;
    }
    timer=schedule(()=>void close().catch(()=>{}),Math.max(0,expiresAt-now()));
    timer?.unref?.();
    return Object.freeze({invoke,close,expiresAt});
  }catch(error){
    await close();
    throw error;
  }
}
