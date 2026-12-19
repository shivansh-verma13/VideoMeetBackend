// Private fixture only. Rendering behind an HTTPS edge does not authenticate
// a user, authorize a call, or imply that arbitrary forwarded headers are safe.
const hostname="videomeet-ai-staging.onrender.com";
const url="https://"+hostname;
const serviceId="srv-dch86dmc6qcc73bsbqd0";
const commit=/^[a-f0-9]{40}$/;
const versionPin=/^[a-f0-9]{64}$/;
const issued=new WeakSet();
const forbidden=/^VIDEOMEET_(PUBLIC|NETLIFY|BETA|AUTH|INVITE)_/;
const owns=(obj,key)=>Object.hasOwn(obj,key);
export const isPrivateReviewedRenderIngress=value=>issued.has(value);
const required=["provider","serviceId","origin","gitCommit","assetManifestSha256","diagnosticCommit",
  "verifiedAt","endsAt","freeInstance","noDirectIngress","httpsEdgeObserved"];
function singleton(req,expected){
  const raw=req?.rawHeaders;
  if(!Array.isArray(raw)||raw.length%2||raw.length>256)return null;
  let value=null;
  for(let i=0;i<raw.length;i+=2){
    if(typeof raw[i]!=="string"||typeof raw[i+1]!=="string")return null;
    if(raw[i].toLowerCase()!==expected)continue;
    if(value!==null)return null;
    value=raw[i+1];
  }
  return value;
}

// evidence is a separately reviewed operator record, not provided by users,
// request headers, self-checks or the code hosting this listener.
export function createPrivateReviewedRenderIngress({env,evidence,expectedAssetManifestSha256,now=Date.now}={}){
  if(env?.VIDEOMEET_PRIVATE_REVIEWED_WEB!=="1")return null;
  const validEnv=()=>env.RENDER==="true"&&env.RENDER_SERVICE_ID===serviceId&&
    env.RENDER_EXTERNAL_URL===url&&env.RENDER_EXTERNAL_HOSTNAME===hostname&&
    env.RENDER_GIT_COMMIT===evidence?.gitCommit&&!Object.keys(env).some(k=>env[k]&&forbidden.test(k));
  if(!validEnv() || !evidence || Array.isArray(evidence) || typeof evidence!=="object" ||
      Object.keys(evidence).length!==required.length || !required.every(key=>owns(evidence,key)) ||
      evidence.provider!=="render" || evidence.serviceId!==serviceId || evidence.origin!==url ||
      !commit.test(evidence.gitCommit??"") || !commit.test(evidence.diagnosticCommit??"") ||
      evidence.gitCommit===evidence.diagnosticCommit || !versionPin.test(expectedAssetManifestSha256??"") ||
      evidence.assetManifestSha256!==expectedAssetManifestSha256 ||
      evidence.freeInstance!==true || evidence.noDirectIngress!==true || evidence.httpsEdgeObserved!==true ||
      !Number.isSafeInteger(evidence.verifiedAt) || !Number.isSafeInteger(evidence.endsAt))
    throw Error("Private Render ingress evidence not admitted");
  const {verifiedAt,endsAt}=evidence;
  const start=now();
  if(!Number.isSafeInteger(start)||verifiedAt>start||verifiedAt<start-900000||
      endsAt<=start||endsAt>start+900000)throw Error("Private Render ingress evidence expired");
  const alive=()=>validEnv()&&now()>=start&&now()<endsAt;
  const edge=req=>alive()&&singleton(req,"host")===hostname&&
      singleton(req,"x-forwarded-proto")==="https"&&/^[a-fA-F0-9]{8,40}-[A-Z]{3}$/.test(singleton(req,"cf-ray")??"");
  const browserMutation=req=>req?.method==="POST"&&edge(req)&&singleton(req,"origin")===url&&
      singleton(req,"sec-fetch-site")==="same-origin";
  const websocket=req=>req?.method==="GET"&&edge(req)&&singleton(req,"origin")===url&&
      singleton(req,"upgrade")?.toLowerCase()==="websocket";
  const serverRead=req=>req?.method==="POST"&&edge(req)&&
    !req.headers?.cookie&&!req.headers?.origin&&!req.headers?.authorization&&
    !singleton(req,"sec-fetch-site");
  const browserAsset=req=>req?.method==="GET"&&edge(req)&&
      (singleton(req,"origin")===null||singleton(req,"origin")===url);
  const policy=Object.freeze({active:alive,browserMutation,websocket,browserAsset,serverRead,endsAt,
    assetManifestSha256:expectedAssetManifestSha256});
  issued.add(policy);
  return policy;
}
