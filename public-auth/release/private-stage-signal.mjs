// Private stage review candidate. Nothing mounts this module automatically.
import {createHash, randomBytes} from "node:crypto";

const host="videomeet-ai-staging.onrender.com";
const origin="https://"+host;
const service="srv-dch86dmc6qcc73bsbqd0";
const usernames=new Set(["fictional-ai-host","fictional-ai-guest"]);
const batonHost="global.turn.getbaton.io";
const urls=Object.freeze([
  `turn:${batonHost}:3478?transport=udp`,
  `turn:${batonHost}:3478?transport=tcp`,
  `turns:${batonHost}:443?transport=tcp`,
]);
const id=value=>typeof value==="string"&&/^[a-zA-Z0-9_-]{1,128}$/.test(value);
const digest=value=>createHash("sha256").update(value).digest("hex");
const ticketShape=value=>typeof value==="string"&&/^[a-zA-Z0-9_-]{43}$/.test(value);
const ttl=10_000, maxRelayMs=5*60_000, minRelayMs=30_000, maxReviewMs=15*60_000;
const absent=(status,code)=>({status,code});
const unavailable=()=>absent(503,"relay_unavailable");

function secureCookieKey(req){
  if(typeof req.headers?.cookie!=="string"||req.headers.cookie.length>4096)return null;
  // Ignore other app cookies, but reject repeated canonical session cookies.
  const values=req.headers.cookie.split(";").map(x=>x.trim()).filter(x=>x.startsWith("__Host-videomeet_session="));
  const value=values[0]?.slice("__Host-videomeet_session=".length);
  return values.length===1&&/^[a-f0-9]{64}$/.test(value??"")?digest(value):null;
}

function strictRequest(req, kind) {
  if(req?.headers?.host!==host||req.headers.origin!==origin)return false;
  if(kind==="post")return req.method==="POST"&&req.headers["sec-fetch-site"]==="same-origin";
  if(kind!=="socket"||req.method!=="GET"||req.headers.upgrade?.toLowerCase()!=="websocket")return false;
  try{
    const url=new URL(req.url,origin);
    // A socket authenticates with its same-origin cookie and a Socket.IO
    // auth payload. Never accept credentials, an existing SID or fallback
    // transport in the URL. CDN may add no parameters here.
    return url.origin===origin&&url.pathname==="/socket.io/"&&!url.hash&&
      [...url.searchParams.keys()].length===2&&url.searchParams.get("EIO")==="4"&&
      url.searchParams.get("transport")==="websocket";
  }catch{return false;}
}

function readBatonReply(value,now,target,expectedProject){
  if(value?.status!==200)return null;
  const {config,expiresAt}=value;
  if(!Number.isSafeInteger(expiresAt)||expiresAt%1000!==0||expiresAt>target||
      expiresAt-now<minRelayMs||config?.iceTransportPolicy!=="relay"||
      !Array.isArray(config.iceServers)||config.iceServers.length!==1)return null;
  const line=config.iceServers[0];
  if(!line||!Array.isArray(line.urls)||line.urls.length!==urls.length||
      new Set(line.urls).size!==urls.length||line.urls.some(u=>!urls.includes(u)))return null;
  const username=typeof line.username==="string"&&/^(\d{10}):(p_[a-zA-Z0-9_-]{3,80}\.[1-9][0-9]{0,8}):([a-f0-9]{32})$/.exec(line.username);
  if(!username||Number(username[1])*1000!==expiresAt||username[2]!==expectedProject||
      typeof line.credential!=="string"||!(/^[a-zA-Z0-9+/]{27}=$/).test(line.credential))return null;
  const readyAt=value.readyAt??now;
  if(!Number.isSafeInteger(readyAt)||readyAt>=expiresAt-minRelayMs||readyAt>now+5000)return null;
  return Object.freeze({readyAt,expiresAt,config:Object.freeze({
    iceTransportPolicy:"relay",iceServers:Object.freeze([Object.freeze({
      urls,username:line.username,credential:line.credential,
    })]),
  })});
}

/** Trusted dependencies only. The Baton adapter must be independently verified
 * free/capped on this staging project and make one deadline-bound reservation per
 * actor (durable or deterministic across a stage restart). All artifacts in this
 * broker are process local. It must not be used for public rollout or scale-out.
 */
export function createPrivateStageSignal({
  env={},accounts,deadline,project,verifyIngress,sessionUser,verifyPrivateRelay,issueRelay,
  now=Date.now,
}={}){
  if(env.VIDEOMEET_AI_REVIEWED_SIGNAL!=="true")return null;
  const start=now();
  if(env.RENDER!=="true"||env.RENDER_SERVICE_ID!==service||env.RENDER_SERVICE_NAME!=="videomeet-ai-staging"||
      env.RENDER_EXTERNAL_HOSTNAME!==host||env.RENDER_EXTERNAL_URL!==origin||
      Object.keys(env).some(n=>env[n]&&/^VIDEOMEET_(?:PUBLIC_|NETLIFY_|INVITE_|BETA_)/.test(n))||
      !Number.isSafeInteger(start)||!Number.isSafeInteger(deadline)||deadline<=start||
      deadline-start>maxReviewMs||!/^p_[a-zA-Z0-9_-]{3,80}\.[1-9][0-9]{0,8}$/.test(project??"")||
      ![verifyIngress,sessionUser,verifyPrivateRelay,issueRelay].every(f=>typeof f==="function")||
      !Array.isArray(accounts)||accounts.length!==2||new Set(accounts.map(a=>a.username)).size!==2||
      new Set(accounts.map(a=>a.id)).size!==2||
      accounts.some(a=>!id(a.id)||!usernames.has(a.username)))
    throw Error("Invalid exact private signaling configuration");
  const users=new Map(accounts.map(a=>[a.id,a.username]));
  const leases=new Map(), tickets=new Map(), bindings=new Map();
  let closed=false;
  const open=()=>!closed&&Number.isSafeInteger(now())&&now()>=start&&now()<deadline;
  async function authenticate(req,kind){
    if(!open()||!strictRequest(req,kind))return null;
    const cookieKey=secureCookieKey(req);
    if(!cookieKey)return null;
    try{
      if(await verifyIngress(req,kind)!==true)return null;
      const user=await sessionUser(req);
      return open()&&users.has(user?.id)&&users.get(user.id)===user.username?
        {userId:user.id,username:user.username,cookieKey}:null;
    }catch{return null;}
  }
  const leaseFor=actor=>{
    if(!actor)return null;
    const lease=leases.get(actor.userId);
    return lease?.cookieKey===actor.cookieKey&&lease.config&&lease.readyAt<=now()&&lease.expiresAt>now()?lease:null;
  };
  const forUi=lease=>({status:200,config:lease.config,readyAt:lease.readyAt,expiresAt:lease.expiresAt});
  return Object.freeze({
    async issueLease(req){
      const actor=await authenticate(req,"post");
      if(!actor)return absent(401,"sign_in_required");
      const prior=leases.get(actor.userId);
      if(prior){
        if(prior.cookieKey!==actor.cookieKey)return absent(403,"relay_not_ready");
        if(prior.config&&prior.expiresAt-now()>=minRelayMs)return forUi(prior);
        return unavailable();
      }
      // No timed-out issue is retried in this review. Reserve the actor slot
      // before any await. At most two credentials for the whole rehearsal.
      const target=Math.floor(Math.min(deadline,now()+maxRelayMs)/1000)*1000;
      if(target-now()<minRelayMs)return unavailable();
      const mark={cookieKey:actor.cookieKey};
      leases.set(actor.userId,mark);
      try{
        const usage=await verifyPrivateRelay({project,expiresAt:target});
        if(!open()||leases.get(actor.userId)!==mark||usage!==true||target-now()<minRelayMs)return unavailable();
        const timeout=AbortSignal.timeout(Math.max(1,Math.min(2000,target-now())));
        const raw=await new Promise((resolve,reject)=>{
          timeout.addEventListener("abort",()=>reject(Error("relay timeout")),{once:true});
          Promise.resolve().then(()=>issueRelay({userId:actor.userId,username:actor.username,
            expiresAt:target,ttlMs:target-now(),signal:timeout})).then(resolve,reject);
        });
        if(timeout.aborted)return unavailable();
        const result=readBatonReply(raw,now(),target,project);
        const active=await authenticate(req,"post");
        if(!result||!active||active.userId!==actor.userId||active.cookieKey!==actor.cookieKey||
            result.expiresAt-now()<minRelayMs||leases.get(actor.userId)!==mark)return unavailable();
        Object.assign(mark,result);
        return forUi(mark);
      }catch{return unavailable();}
    },
    async issueTicket(req){
      const actor=await authenticate(req,"post");
      if(!actor)return absent(401,"sign_in_required");
      const lease=leaseFor(actor);
      if(bindings.has(actor.userId)||!lease||lease.expiresAt-now()<minRelayMs)return absent(403,"relay_not_ready");
      const proof=randomBytes(32).toString("base64url");
      const expiresAt=Math.min(now()+ttl,lease.expiresAt,deadline);
      tickets.set(actor.userId,{digest:digest(proof),cookieKey:actor.cookieKey,expiresAt});
      return {status:200,ticket:proof,expiresAt};
    },
    async consumeTicket(req,proof){
      if(!ticketShape(proof))return null;
      const actor=await authenticate(req,"socket");
      if(!actor)return null;
      const row=tickets.get(actor.userId),lease=leaseFor(actor);
      if(bindings.has(actor.userId)||!row||row.expiresAt<=now()||!lease||row.cookieKey!==actor.cookieKey||row.digest!==digest(proof))return null;
      // No await between test and delete: one use in this one process.
      tickets.delete(actor.userId);
      const binding=Object.freeze({userId:actor.userId,expiresAt:lease.expiresAt});
      bindings.set(actor.userId,binding);
      return binding;
    },
    async isEligible(req,binding){
      if(!binding||bindings.get(binding.userId)!==binding||binding.expiresAt<=now())return false;
      const actor=await authenticate(req,"socket");
      return actor?.userId===binding.userId&&leaseFor(actor)?.expiresAt===binding.expiresAt;
    },
    getSharedDeadline(left,right){
      if(!open()||!left||!right||bindings.get(left.userId)!==left||bindings.get(right.userId)!==right||left.userId===right.userId)return null;
      const earliest=Math.min(left.expiresAt,right.expiresAt,deadline);
      return earliest>now()?earliest:null;
    },
    release(binding){if(binding&&bindings.get(binding.userId)===binding)bindings.delete(binding.userId);},
    close(){closed=true;tickets.clear();leases.clear();bindings.clear();},
  });
}
