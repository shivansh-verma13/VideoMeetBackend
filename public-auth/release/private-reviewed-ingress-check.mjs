// Read-only staging diagnostic. Not an authentication mechanism. This
// reports a handful of booleans to an existing fictional session; it does
// not enable transcript routes and does not change app-wide proxy trust.
const stagingHost="videomeet-ai-staging.onrender.com";
const serviceId="srv-dch86dmc6qcc73bsbqd0";
const shas=/^[a-f0-9]{40}$/;
const allowNames=new Set(["fictional-ai-host","fictional-ai-guest"]);
const forbidden=/^VIDEOMEET_(PUBLIC|NETLIFY|BETA|AUTH|INVITE)_/;
function single(req,wanted){
  const headers=req?.rawHeaders;
  if (!Array.isArray(headers) || headers.length%2!==0 || headers.length>160) return false;
  const values=[];
  for(let index=0;index<headers.length;index+=2)
    if(typeof headers[index]==="string" && headers[index].toLowerCase()===wanted)values.push(headers[index+1]);
  return values.length===1 ? values[0] : false;
}

function fail(code) { throw Object.assign(Error("Invalid isolated ingress test"),{code}); }

export function createPrivateReviewedIngressCheck({env, expectedCommit, sessionUser, fictionalAccounts,now=Date.now}={}) {
  if(env?.VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC!=="1")return null;
  const config=()=>env.RENDER==="true" && env.RENDER_SERVICE_ID===serviceId &&
    env.RENDER_EXTERNAL_URL==="https://"+stagingHost && env.RENDER_EXTERNAL_HOSTNAME===stagingHost &&
    typeof expectedCommit==="string" && shas.test(expectedCommit) && env.RENDER_GIT_COMMIT===expectedCommit &&
    !Object.keys(env).some(name=>forbidden.test(name)&&env[name]);
  const expiry=Number(env.VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS);
  const start=now();
  if (!config())fail("VM_INGRESS_TARGET");
  if (!Number.isSafeInteger(expiry) || start>=expiry || expiry-start>600000)fail("VM_INGRESS_WINDOW");
  if (typeof sessionUser!=="function" || !Array.isArray(fictionalAccounts) || fictionalAccounts.length!==2)
    fail("VM_INGRESS_AUTH");
  const actors=new Map();
  for(const row of fictionalAccounts) {
    if (typeof row?.id!=="string" || !row.id || !allowNames.has(row.username) || actors.has(row.id) ||
        [...actors.values()].includes(row.username))throw Error("Invalid isolated ingress accounts");
    actors.set(row.id,row.username);
  }
  const open=()=>config()&&now()>=start&&now()<expiry;
  return async function check(req,res) {
    res.setHeader("Cache-Control","no-store");
    const deny=()=>res.status(404).json({available:false});
    if(!open() || req.method!=="POST" || single(req,"host")!==stagingHost ||
        single(req,"origin")!=="https://"+stagingHost || single(req,"sec-fetch-site")!=="same-origin" ||
        !req.body || Array.isArray(req.body) || typeof req.body!=="object" || Object.keys(req.body).length)return deny();
    let actor;
    try{actor=await sessionUser(req);}catch{return deny();}
    if(!open() || !actor || actors.get(actor.id)!==actor.username)return deny();
    const ray=single(req,"cf-ray");
    return res.status(200).json({
      nativeTls:req.socket?.encrypted===true,
      edgeHttpsIndicator:single(req,"x-forwarded-proto")==="https",
      cloudflareMarker:typeof ray==="string" && /^[a-fA-F0-9]{8,40}-[A-Z]{3}$/.test(ray),
      enableWrites:false,
    });
  };
}
