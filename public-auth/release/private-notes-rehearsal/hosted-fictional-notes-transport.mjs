// Contract-equivalent with the reviewed localhost Notes transport. The old
// localhost implementation and public service are intentionally untouched.
import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";

export const NOTES_REVIEW_VIDEO_ORIGIN="https://videomeet-ai-staging.onrender.com";
export const NOTES_REVIEW_NOTES_ORIGIN="https://videomeet-notes-rehearsal.onrender.com";
const videoHost=new URL(NOTES_REVIEW_VIDEO_ORIGIN).host;
const videoService="srv-dch86dmc6qcc73bsbqd0";
const notesService="srv-dchrjlgn74is73aqcofg";
const readPath="/internal/fictional-notes-v1/videomeet/read";
const preparePath="/internal/fictional-notes-v1/notes/prepare";
const ip="127.0.0.1"; // Signed logical fixture identity, never a claim about TCP ingress.
const ttl=4000, maximum=6*60*60_000;
const hash=value=>createHash("sha256").update(value).digest("hex");
const hex=/^[a-f0-9]{64}$/;
const ref=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(value);
const record=(value,keys)=>value && typeof value==="object"&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const recapOf=({roomId,epoch,revision})=>({roomId,epoch,revision});
function valid(payload) {
  if (!record(payload,["owner","proposalId","recap"]) || !ref(payload.owner) || !hex.test(payload.proposalId??"") ||
      !record(payload.recap,["roomId","epoch","revision"]) || !ref(payload.recap.roomId) ||
      !ref(payload.recap.epoch) || !Number.isSafeInteger(payload.recap.revision) || payload.recap.revision<0) return false;
  return hash(JSON.stringify(["fictional-export-v1",payload.owner,recapOf(payload.recap)]))===payload.proposalId;
}
function signature(key,time,target){
  return createHmac("sha256",key).update(JSON.stringify([time,ip,"POST",target])).digest("hex");
}

export function hostedFictionalNotesConfig(env={},now=Date.now) {
  if (env.NOTES_REVIEW_SENDER_ENABLED!=="true") return null;
  const started=now();
  const expiresAt=typeof env.NOTES_REVIEW_EXPIRES_AT==="string" && /^\d{13}$/.test(env.NOTES_REVIEW_EXPIRES_AT)
    ? Number(env.NOTES_REVIEW_EXPIRES_AT) : NaN;
  const prepareKey=env.NOTES_REVIEW_PREPARE_KEY,readKey=env.NOTES_REVIEW_READ_KEY;
  // Owner verifies the actual receiver ID before enabling; the receiver proves
  // its own matching provider ID and owns the other half of these distinct keys.
  const receiverService=env.NOTES_REVIEW_RECEIVER_SERVICE_ID;
  if (env.RENDER!=="true" || env.RENDER_SERVICE_ID!==videoService ||
      env.RENDER_EXTERNAL_HOSTNAME!==videoHost || env.RENDER_EXTERNAL_URL!==NOTES_REVIEW_VIDEO_ORIGIN ||
      env.NOTES_REVIEW_RECEIVER_ORIGIN!==NOTES_REVIEW_NOTES_ORIGIN ||
      receiverService!==notesService ||
      !Number.isSafeInteger(started)||!Number.isSafeInteger(expiresAt)||expiresAt<=started||expiresAt>started+maximum ||
      typeof prepareKey!=="string" || typeof readKey!=="string" || !hex.test(prepareKey) || !hex.test(readKey) || prepareKey===readKey ||
      Object.keys(env).some(key=>env[key]&&/^(VIDEOMEET_(?:PUBLIC|BETA|NETLIFY|AUTH|STAGING)_|VIDEOMEET_AI_ATLAS_)|^VIDEOMEET_INVITE_BETA$|^TURN_/.test(key))) {
    throw Error("Invalid isolated fictional Notes sender configuration");
  }
  return Object.freeze({prepareKey,readKey,expiresAt,active(){
    const value=now();
    return Number.isSafeInteger(value)&&value>=started&&value<expiresAt;
  }});
}

export function createHostedFictionalNotesSender({config,state,ownerId,exactRecap,fetcher=globalThis.fetch,now=Date.now}={}) {
  if (!config || !ref(ownerId) || !ref(exactRecap?.roomId)||!ref(exactRecap?.epoch)||
      !Number.isSafeInteger(exactRecap?.revision)||exactRecap.revision<0 ||
      typeof state?.consume!=="function" || typeof state?.purge!=="function" || typeof fetcher!=="function") {
    throw Error("Expected isolated fictional Notes sender dependencies");
  }
  let reader;
  const allowed=payload=>config.active() && valid(payload) && payload.owner===ownerId &&
    payload.recap.roomId===exactRecap.roomId && payload.recap.epoch===exactRecap.epoch &&
    payload.recap.revision===exactRecap.revision;
  async function current(payload) {
    if(!allowed(payload) || !reader)return null;
    const data=await reader(payload.owner,payload.proposalId);
    return allowed(payload)&&data?.userId===ownerId&&data.proposalId===payload.proposalId&&data.status==="approved"&&
      data.recap?.roomId===exactRecap.roomId&&data.recap.epoch===exactRecap.epoch&&data.recap.revision===exactRecap.revision ? data:null;
  }

  return {
    registerApprovalReader(next){
      if(reader||typeof next!=="function")throw Error("Only one authoritative recap reader is allowed");
      reader=next;
    },
    async prepare(owner,proposalId,recap){
      try{
        const payload={owner,proposalId,recap:recapOf(recap)};
        if(!await current(payload))return null;
        const body=JSON.stringify(payload);
        const time=String(now());
        const target=preparePath+"?nonce="+randomUUID()+"&digest="+hash(body);
        const remaining=config.expiresAt-now();
        if(!config.active()||remaining<1)return null;
        const response=await fetcher(NOTES_REVIEW_NOTES_ORIGIN+target,{method:"POST",redirect:"error",cache:"no-store",
          signal:AbortSignal.timeout(Math.min(3000,remaining)),headers:{"content-type":"application/json",
            "x-notes-proxy-time":time,"x-notes-client-ip":ip,"x-notes-proxy-signature":signature(config.prepareKey,time,target)},body});
        if(!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")??""))return null;
        if(Number(response.headers.get("content-length"))>1024)return null;
        let size=0;const parts=[];
        for await(const chunk of response.body) {
          size+=chunk.length;
          if(size>1024)return null;
          parts.push(chunk);
        }
        const prepared=JSON.parse(Buffer.concat(parts).toString("utf8"));
        if(!record(prepared,["proof","consentUrl","expiresAt"]) ||
            typeof prepared.proof!=="string"||!/^[-_a-zA-Z0-9]{43}$/.test(prepared.proof) ||
            prepared.consentUrl!==NOTES_REVIEW_NOTES_ORIGIN+"/export/meeting" ||
            !Number.isSafeInteger(prepared.expiresAt)||prepared.expiresAt<=now()||
            prepared.expiresAt>config.expiresAt||!await current(payload))return null;
        return prepared;
      }catch{return null;}
    },
    mountRead(app){
      app.post(readPath,async(req,res)=>{
        res.set("Cache-Control","no-store");
        try{
          if(!config.active() || req.get("host")!==videoHost || req.get("X-Notes-Client-IP")!==ip ||
              req.get("origin") || req.headers.cookie || !req.is("application/json"))return res.sendStatus(403);
          const target=req.originalUrl;
          const match=/^\?nonce=([a-f0-9-]{36})&digest=([a-f0-9]{64})$/.exec(target.slice(readPath.length));
          const time=req.get("X-Notes-Proxy-Time"), supplied=req.get("X-Notes-Proxy-Signature");
          if(!match||!target.startsWith(readPath+"?")||!/^\d{13}$/.test(time??"")||
              Math.abs(Number(time)-now())>=ttl||!hex.test(supplied??"")||
              !timingSafeEqual(Buffer.from(supplied,"hex"),Buffer.from(signature(config.readKey,time,target),"hex")))return res.sendStatus(403);
          let size=0;const parts=[];
          for await(const chunk of req){size+=chunk.length;if(size>1024)return res.sendStatus(413);parts.push(chunk);}
          const raw=Buffer.concat(parts);
          if(hash(raw)!==match[2])return res.sendStatus(403);
          let payload;
          try{payload=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw));}
          catch{return res.sendStatus(400);}
          if(!valid(payload))return res.sendStatus(400);
          const at=now();
          if(!config.active()||Math.abs(Number(time)-at)>=ttl)return res.sendStatus(403);
          state.purge(at);
          if(!await state.consume({purpose:"read",nonce:match[1],expiresAt:Number(time)+ttl,now:at}))return res.sendStatus(403);
          const result=await current(payload);
          return result ? res.json(result) : res.sendStatus(404);
        } catch { return res.sendStatus(503); }
      });
    },
  };
}
