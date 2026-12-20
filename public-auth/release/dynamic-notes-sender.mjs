// Private rehearsal source only. Same established signed endpoint protocol.
// This module prepares a capability; it cannot authenticate Notes or save a note.
import {createHash,createHmac,randomUUID,timingSafeEqual} from "node:crypto";

export const VIDEO_ORIGIN="https://videomeet-ai-staging.onrender.com";
export const NOTES_ORIGIN="https://videomeet-notes-rehearsal.onrender.com";
export const VIDEO_SERVICE="srv-dch86dmc6qcc73bsbqd0";
export const NOTES_SERVICE="srv-dchrjlgn74is73aqcofg";
export const RECEIVER_OWNER="fictional-vm-review-owner"; // Existing receiver contract.
export const READ_PATH="/internal/fictional-notes-v1/videomeet/read";
export const PREPARE_PATH="/internal/fictional-notes-v1/notes/prepare";
const host=new URL(VIDEO_ORIGIN).host;
const ip="127.0.0.1"; // Signed logical identity, not TCP ingress evidence.
const freshness=4000, maxWindow=600000, maxMessage=1024;
const ref=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(v);
const hex=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const record=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&
  Object.keys(o).length===keys.length&&keys.every(k=>Object.hasOwn(o,k));
const hash=value=>createHash("sha256").update(value).digest("hex");
const signature=(key,time,target)=>createHmac("sha256",key).update(JSON.stringify([time,ip,"POST",target])).digest("hex");
const same=(left,right)=>left?.roomId===right?.roomId&&left?.epoch===right?.epoch&&left?.revision===right?.revision;
const scope=({roomId,epoch,revision})=>({roomId,epoch,revision});
function valid(payload){
  const recap=payload?.recap;
  return record(payload,["owner","proposalId","recap"])&&payload.owner===RECEIVER_OWNER&&
    record(recap,["roomId","epoch","revision"])&&ref(recap.roomId)&&ref(recap.epoch)&&
    Number.isSafeInteger(recap.revision)&&recap.revision>=0&&hex(payload.proposalId)&&
    payload.proposalId===hash(JSON.stringify(["fictional-export-v1",payload.owner,scope(recap)]));
}
async function bounded(source){
  if(!source?.[Symbol.asyncIterator])return null;
  const parts=[];let length=0;
  for await(const part of source){
    length+=part.length;
    if(length>maxMessage)return null;
    parts.push(part);
  }
  return Buffer.concat(parts,length);
}
function materialize(data, payload, snapshot){
  if(data?.status!=="approved"||data.userId!==payload.owner||data.proposalId!==payload.proposalId||
      !same(data.recap,payload.recap)||
      typeof data.title!=="string"||!data.title.trim()||data.title.length>120||
      typeof data.body!=="string"||!data.body.trim()||data.body.length>16000||
      !Array.isArray(data.sources)||!data.sources.length||data.sources.length>50||
      !Array.isArray(snapshot?.segments)||snapshot.segments.length>80)return null;
  const present=new Set(snapshot.segments.map(row=>row?.segmentId));
  const seen=new Set();
  const sources=[];
  for(const row of data.sources){
    if(!record(row,["meetingId","segmentId"])||row.meetingId!==payload.recap.roomId||
        !ref(row.segmentId)||!present.has(row.segmentId)||seen.has(row.segmentId))return null;
    seen.add(row.segmentId);
    sources.push({meetingId:row.meetingId,segmentId:row.segmentId});
  }
  // Allow only canonical approved recap fields. Never send raw segments,
  // hidden provider credentials, Notes identity, or approval internals.
  return {userId:data.userId,proposalId:data.proposalId,status:"approved",recap:scope(payload.recap),
    title:data.title,body:data.body,sources};
}

/** Supply the persisted exact fictional owner resolver (accountId, refs, callback)
 * used by mountRetainedNotesReview, not the process-local latest pointer. The
 * registered reader is that mount's independently opted-in digest approval reader.
 * verifyIngress is an independently verified exact staging TLS boundary.
 */
export function createDynamicStagingNotesSender({
  env={},receiverApproval,withExactFictionalOwnerRecap,verifyIngress,state,
  fetcher=globalThis.fetch,now=Date.now,report=()=>{},
}={}){
  if(env.NOTES_REVIEW_SENDER_ENABLED!=="true")return null;
  const start=now(), expiresAt=Number(env.NOTES_REVIEW_EXPIRES_AT);
  const {NOTES_REVIEW_PREPARE_KEY:prepareKey,NOTES_REVIEW_READ_KEY:readKey}=env;
  if(env.RENDER!=="true"||env.RENDER_SERVICE_ID!==VIDEO_SERVICE||env.RENDER_SERVICE_NAME!=="videomeet-ai-staging"||
      env.RENDER_EXTERNAL_HOSTNAME!==host||env.RENDER_EXTERNAL_URL!==VIDEO_ORIGIN||
      env.NOTES_REVIEW_RECEIVER_ORIGIN!==NOTES_ORIGIN||env.NOTES_REVIEW_RECEIVER_SERVICE_ID!==NOTES_SERVICE||
      !Number.isSafeInteger(start)||!/^\d{13}$/.test(env.NOTES_REVIEW_EXPIRES_AT??"")||
      expiresAt<=start||expiresAt-start>maxWindow||
      !receiverApproval||receiverApproval.scope!=="fictional-notes-rehearsal"||
      receiverApproval.serviceId!==NOTES_SERVICE||receiverApproval.origin!==NOTES_ORIGIN||
      receiverApproval.videoOwnerId!==RECEIVER_OWNER||receiverApproval.verifiedExactTlsAndReceiver!==true||
      receiverApproval.isolatedFictionalWritesOnly!==true||!Number.isSafeInteger(receiverApproval.notBefore)||
      !Number.isSafeInteger(receiverApproval.expiresAt)||receiverApproval.notBefore>start||
      receiverApproval.expiresAt<expiresAt||receiverApproval.expiresAt-receiverApproval.notBefore>maxWindow||
      !hex(prepareKey)||!hex(readKey)||prepareKey===readKey||
      Object.keys(env).some(k=>env[k]&&/^VIDEOMEET_(?:PUBLIC_|NETLIFY_|AUTH_|INVITE_|BETA_)/.test(k))||
      ![withExactFictionalOwnerRecap,verifyIngress,state?.consume,state?.purge,fetcher].every(f=>typeof f==="function"))
    throw Error("Invalid exact private dynamic Notes sender dependencies");
  let reader,mounted=false,closed=false;
  const reportSafe=code=>{try{report(code);}catch{/* Diagnostics must not affect authorization. */}};
  const unavailable=code=>{reportSafe(code);return null;};
  const active=()=>!closed&&Number.isSafeInteger(now())&&now()>=start&&now()<expiresAt;
  async function current(payload){
    if(!active()||!valid(payload)||!reader)return null;
    const found=await withExactFictionalOwnerRecap(payload.owner,payload.recap,async(principal,refs,snapshot,meta)=>{
      if(!active()||principal?.accountId!==payload.owner||!ref(principal?.tenantId)||!same(refs,payload.recap)||
          snapshot?.revision!==payload.recap.revision||!Number.isSafeInteger(meta?.expiresAt)||meta.expiresAt<=now())return null;
      const approved=await reader(payload.owner,payload.proposalId);
      if(!active()||meta.expiresAt<=now())return null;
      const wire=materialize(approved,payload,snapshot);
      return wire&&{wire,digest:hash(JSON.stringify(wire)),expiresAt:Math.min(meta.expiresAt,expiresAt)};
    });
    return active()&&found?.expiresAt>now()&&same(found.wire?.recap,payload.recap)?found:null;
  }

  return Object.freeze({
    registerApprovalReader(next){
      if(reader||typeof next!=="function")throw Error("One authoritative private approval reader required");
      reader=next;
    },
    async prepare(owner,proposalId,expectedRecap){
      try{
        if(!expectedRecap)return unavailable("prepare_scope_missing");
        const payload={owner,proposalId,recap:scope(expectedRecap)};
        const approved=await current(payload);
        if(!approved)return unavailable("prepare_approval_unavailable");
        // The signed outer request carries the exact shorter window. Notes
        // may be open longer but may not mint a grant that outlives this call.
        const time=String(now()), body=JSON.stringify({...payload,senderDeadline:approved.expiresAt});
        const target=PREPARE_PATH+"?nonce="+randomUUID()+"&digest="+hash(body);
        const remaining=approved.expiresAt-now();
        if(!active()||remaining<=0)return unavailable("prepare_expired");
        const response=await fetcher(NOTES_ORIGIN+target,{method:"POST",redirect:"error",cache:"no-store",
          signal:AbortSignal.timeout(Math.min(7000,remaining)),headers:{"content-type":"application/json",
            "x-notes-proxy-time":time,"x-notes-client-ip":ip,"x-notes-proxy-signature":signature(prepareKey,time,target)},body});
        if(!active())return unavailable("prepare_expired");
        if(!response.ok)return unavailable(response.status===403?"prepare_receiver_denied":
          response.status===404?"prepare_receiver_unavailable":"prepare_receiver_failed");
        if(response.redirected||
            (response.url&&response.url!==NOTES_ORIGIN+target)||
            !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")??"")||
            Number(response.headers.get("content-length"))>maxMessage)return unavailable("prepare_bad_response");
        const bytes=await bounded(response.body);
        const proof=bytes&&JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));
        if(!record(proof,["proof","consentUrl","expiresAt"])||typeof proof.proof!=="string"||!/^[-_a-zA-Z0-9]{43}$/.test(proof.proof)||
            proof.consentUrl!==NOTES_ORIGIN+"/export/meeting"||!Number.isSafeInteger(proof.expiresAt)||
            proof.expiresAt<=now()||proof.expiresAt>approved.expiresAt)return unavailable("prepare_bad_proof_window");
        const latest=await current(payload);
        if(latest?.digest!==approved.digest||proof.expiresAt<=now()||proof.expiresAt>latest.expiresAt)
          return unavailable("prepare_recheck_failed");
        reportSafe("prepare_ready");
        return proof;
      }catch(error){return unavailable(error?.name==="TimeoutError"?"prepare_timeout":"prepare_failed");}
    },
    mountRead(app){
      if(mounted||typeof app?.post!=="function")throw Error("One private read mount required");
      mounted=true;
      app.post(READ_PATH,async(req,res)=>{
        res.set("Cache-Control","no-store");
        try{
          if(!active()||req.method!=="POST"||req.get("host")!==host||
              req.get("X-Notes-Client-IP")!==ip||req.get("origin")||req.get("authorization")||
              req.headers.cookie||!req.is("application/json")||await verifyIngress(req)!==true)return res.sendStatus(403);
          const target=req.originalUrl;
          const match=typeof target==="string"&&target.startsWith(READ_PATH+"?")&&
            /^\?nonce=([a-f0-9-]{36})&digest=([a-f0-9]{64})$/.exec(target.slice(READ_PATH.length));
          const time=req.get("X-Notes-Proxy-Time"), supplied=req.get("X-Notes-Proxy-Signature");
          if(!active()||!match||!/^\d{13}$/.test(time??"")||Math.abs(Number(time)-now())>=freshness||!hex(supplied)||
              !timingSafeEqual(Buffer.from(supplied,"hex"),Buffer.from(signature(readKey,time,target),"hex")))return res.sendStatus(403);
          const bytes=await bounded(req);
          if(!bytes)return res.sendStatus(413);
          if(hash(bytes)!==match[2])return res.sendStatus(403);
          let payload;
          try{payload=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes));}
          catch{return res.sendStatus(400);}
          if(!valid(payload))return res.sendStatus(400);
          const at=now();
          if(!active()||Math.abs(Number(time)-at)>=freshness)return res.sendStatus(403);
          await state.purge(at);
          if(!await state.consume({purpose:"read",nonce:match[1],expiresAt:Number(time)+freshness,now:at}))return res.sendStatus(403);
          const result=await current(payload);
          if(!(result?.expiresAt>now())||Math.abs(Number(time)-now())>=freshness) {
            reportSafe("read_approval_unavailable");
            return res.sendStatus(404);
          }
          reportSafe("read_ready");
          return res.json(result.wire);
        }catch{return res.sendStatus(503);}
      });
    },
    close(){closed=true;reader=undefined;},
  });
}
