import {readFile} from "node:fs/promises";
import {createServer} from "node:http";
import {randomUUID} from "node:crypto";
import {PRIVATE_AI_ORIGIN} from "../meeting-ai/private-staging-policy.js";
import {openPrivateSyntheticLane,privateSyntheticConfig} from "./private-synthetic-launch.mjs";
import {createConsentLedger} from "../meeting-ai/consent-ledger.mjs";
import {openFictionalConsentCollection} from "../meeting-ai/fictional-consent-sqlite.mjs";
import {openFictionalMongoConsentCollection,STAGING_LEDGER_DB} from "../meeting-ai/fictional-consent-mongo.mjs";
import {openMongoFictionalExportApprovals} from "../meeting-ai/fictional-export-approval-mongo.mjs";
import {createVerifiedCallConsent} from "../meeting-ai/verified-call-consent.mjs";
import {createSpeechCitedAnswer} from "../meeting-ai/speech-cited-answer.mjs";
import {createRetainedDraftComposer} from "../meeting-ai/retained-draft-composer.mjs";

export const reviewPrefix="/private-synthetic-review";
const tenantId="videomeet-synthetic-rehearsal";
const defaultRoster=["fictional-vm-review-owner","fictional-vm-review-guest"];
const actions=new Set(["session","consent","reveal","during","retain","finish","after","brief","recap","withdraw","confirm-line","notes-preview","notes-approve","notes-opt-in","notes-check"]);
// No audio, transcript upload, ordinary account endpoints, or external Notes calls.
export async function createPrivateSyntheticHttp({env,verifySession,sessions,now=Date.now,requireHttpsIngress=false,roster=defaultRoster,mongoClient}={}){
  const config=privateSyntheticConfig(env,now());
  if(!config)return null;
  if(typeof verifySession!=="function")throw Error("Dedicated synthetic session verifier required");
  if(requireHttpsIngress&&!mongoClient)throw Error("Hosted rehearsal requires the isolated durable store");
  const [owner,guest]=roster;
  if (roster.length!==2 || !owner || !guest || owner===guest) throw Error("Invalid fictional roster");
  const assets=sessions?new Map(await Promise.all([
    [reviewPrefix,"index.html","text/html; charset=utf-8"],
    [reviewPrefix+"/review.js","review.js","text/javascript; charset=utf-8"],
  ].map(async ([path,name,type])=>[path,{type,body:await readFile(new URL("./private-synthetic-page/"+name,import.meta.url))}]))):new Map();
  let server, ledger, bridge, binding, sealed, approvals, closed=false, queue=Promise.resolve();
  const active=()=>!closed&&now()<config.expiresAt;
  const call={id:randomUUID()};
  const lane=await openPrivateSyntheticLane({env,now,async openScope(){
    const store=mongoClient?await openFictionalMongoConsentCollection(mongoClient,{
      database:STAGING_LEDGER_DB,now,deadline:config.expiresAt,
    }):openFictionalConsentCollection(":memory:");
    ledger=createConsentLedger(store,{now,requireSpeakerReview:true,retentionDeadline:config.expiresAt});
    bridge=createVerifiedCallConsent({ledger,now,findVerifiedScope:async ids=>
      ids.length===2&&roster.every(id=>ids.includes(id))?{tenantId,accountIds:roster,fictional:true}:null});
    try {
      const retained=await ledger.locateLatestFictionalRecap(owner);
      if(retained?.tenantId===tenantId) sealed={roomId:retained.roomId,epoch:retained.epoch,revision:retained.revision};
      await bridge.answered(call,...roster.map(userId=>({connected:true,data:{userId}})));
      const {roomId,epoch}=await bridge.fictionalControl({accountId:owner});
      binding={roomId,epoch};
      return {scope:{tenantId,ownerId:owner,...binding,expiresAt:config.expiresAt},ledger,async close(){
        closed=true;
        server?.close();
        server?.closeAllConnections();
        await queue;
        try {
          // At the absolute cutoff the capped Mongo rows are already
          // inaccessible, even if physical TTL deletion has not run yet.
          if(now()<config.expiresAt) await bridge.ended(call);
        } catch(error) {
          if(now()<config.expiresAt) throw error;
        } finally {try {store.close?.();} finally {await sessions?.close();}}
      }};
    }catch(error){store.close?.();throw error;}
  }});
  const during=createSpeechCitedAnswer(ledger), after=createSpeechCitedAnswer(ledger,{finalized:true});
  const draft=createRetainedDraftComposer(ledger);
  try {
    if(mongoClient)approvals=await openMongoFictionalExportApprovals(mongoClient,{
      database:STAGING_LEDGER_DB,now,readCurrentRecap:(accountId,refs)=>bridge.withExactFictionalOwnerRecap(
        accountId,refs,async (principal,exact,snapshot,{expiresAt})=>{
          const item=await draft(principal,exact,"recap");
          return item.status==="draft"&&{mode:"fictional-review",userId:accountId,recap:refs,expiresAt,
            title:"Fictional VideoMeet recap",body:item.sections.flatMap(section=>section.items.map(line=>line.text)).join("\n"),
            sources:item.evidence.map(({ref})=>ref),segmentIds:snapshot.segments.map(line=>line.segmentId)};
        }),
    });
  } catch (error) { await lane.close(); throw error; }
  const exactKeys=(body,keys)=>Object.keys(body).length===keys.length&&keys.every(key=>Object.hasOwn(body,key));
  const hex=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s);
  async function dispatch(action,actor,body){
    const accountId=actor.id;
    if(action==="reveal")return !sealed&&lane.invoke({origin:PRIVATE_AI_ORIGIN,sessionUser:actor,body});
    const keys=Object.keys(body);
    if(action==="session")return keys.length?undefined:{role:accountId===owner?"host":"guest"};
    if(action.startsWith("notes-")){
      if(!approvals||!sealed||accountId!==owner)return null;
      if(action==="notes-preview")return exactKeys(body,[])?approvals.previewRecap(accountId,sealed):undefined;
      if(action==="notes-approve")return exactKeys(body,["confirmation","digest"])&&hex(body.digest)
        ? approvals.approveRecap(accountId,sealed,body.confirmation,body.digest):undefined;
      if(action==="notes-opt-in")return exactKeys(body,["proposalId","confirmation"])&&hex(body.proposalId)
        ? await approvals.optIn(accountId,body.proposalId,sealed,body.confirmation)&&{optedIn:true,saved:false}:undefined;
      if(action==="notes-check")return exactKeys(body,["proposalId"])&&hex(body.proposalId)
        ? !!await approvals.readFictionalApproval(accountId,body.proposalId)&&{eligible:true,saved:false}:undefined;
    }
    if(action==="consent"){
      if(sealed)return null;
      if(keys.length!==1||!Object.hasOwn(body,"granted")||typeof body.granted!=="boolean")return undefined;
      return bridge.fictionalControl({accountId,expected:binding,granted:body.granted});
    }
    if(["during","after"].includes(action)){
      if(keys.length!==1||!Object.hasOwn(body,"question")||typeof body.question!=="string"||
          !body.question.trim()||body.question.length>250)return undefined;
      if(action==="after")return sealed?bridge.withLatestFictionalRecap(accountId,
        (principal,refs)=>after(principal,refs,body.question),sealed):null;
      const state=await bridge.fictionalControl({accountId});
      return state?.consented&&Number.isSafeInteger(state.revision)?
        during({tenantId,accountId},{...binding,revision:state.revision},body.question):null;
    }
    if(keys.length!==0)return undefined;
    if(action==="confirm-line"){
      if(sealed||accountId!==owner)return null;
      const state=await bridge.fictionalControl({accountId});
      if(!state?.consented||!Number.isSafeInteger(state.revision))return null;
      const refs={...binding,revision:state.revision};
      const principal={tenantId,accountId};
      const snapshot=await ledger.readProvisionalForReview(principal,refs);
      const line=snapshot?.segments.find(item=>!item.reviewed && item.editable);
      return line?ledger.confirmReviewedSpeech(principal,{
        ...refs,segmentId:line.segmentId,text:line.text,confirmation:"confirm-transcript-correction",
      }):null;
    }
    if(action==="retain")return !sealed&&await bridge.allowFictionalRecap({accountId,...binding})?{approved:true}:null;
    if(action==="finish"){
      if(accountId!==owner||sealed)return null;
      const result=await bridge.finishFictionalRecap(call);
      if(!result)return null;
      sealed={...binding,revision:result.revision};
      return {retained:true};
    }
    if(action==="recap"||action==="brief")return sealed?bridge.withLatestFictionalRecap(accountId,
      (principal,refs)=>draft(principal,refs,action),sealed):null;
    if(action==="withdraw")return sealed&&await bridge.withdrawLatestFictionalRecap(accountId,sealed)?{withdrawn:true}:null;
    return null;
  }
  server=createServer({requestTimeout:5000,headersTimeout:5000},async(req,res)=>{
    const send=(status,result)=>{if(res.destroyed)return;res.writeHead(status,{
      "Cache-Control":"no-store","Permissions-Policy":"microphone=(), camera=()","X-Robots-Tag":"noindex",
      "Content-Type":"application/json","X-Content-Type-Options":"nosniff",
    });res.end(JSON.stringify(result));};
    try{
      const path=req.url??"";
      if(requireHttpsIngress&&path==="/healthz"&&req.method==="GET"){
        res.writeHead(active()?204:503,{"Cache-Control":"no-store","X-Robots-Tag":"noindex"});
        return res.end();
      }
      if(requireHttpsIngress&&req.headers["x-forwarded-proto"]!=="https")return send(404,{});
      const action=path.startsWith(reviewPrefix+"/")?path.slice(reviewPrefix.length+1):"";
      const asset=assets.get(path);
      if(asset&&active()&&req.method==="GET"&&req.headers.host===new URL(PRIVATE_AI_ORIGIN).host&&
          (!req.headers.origin||req.headers.origin===PRIVATE_AI_ORIGIN)&&
          ["same-origin","none",undefined].includes(req.headers["sec-fetch-site"])){
        res.writeHead(200,{"Cache-Control":"no-store","Content-Type":asset.type,"X-Content-Type-Options":"nosniff",
          "X-Robots-Tag":"noindex, nofollow","Referrer-Policy":"same-origin","Permissions-Policy":"microphone=(), camera=()",
          "Content-Security-Policy":"default-src 'none'; script-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'"});
        return res.end(asset.body);
      }
      const authAction=!!sessions&&["login","logout"].includes(action);
      if(!active()||req.method!=="POST"||(!actions.has(action)&&!authAction)||req.headers.host!==new URL(PRIVATE_AI_ORIGIN).host)
        return send(404,{});
      if(req.headers.origin!==PRIVATE_AI_ORIGIN||req.headers["sec-fetch-site"]!=="same-origin")return send(403,{});
      if(!/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"]??""))return send(415,{});
      if(authAction)return sessions.handle(req,res);
      const actor=await verifySession(req);
      if(!roster.includes(actor?.id))return send(401,{});
      const chunks=[];let size=0;
      for await(const part of req.iterator({destroyOnReturn:false})){
        size+=part.length;if(size>1024){res.setHeader("Connection","close");return send(413,{});}chunks.push(part);
      }
      let body;
      try {body=JSON.parse(Buffer.concat(chunks).toString("utf8"));} catch {return send(400,{});}
      if(!body||typeof body!=="object"||Array.isArray(body))return send(400,{});
      if(action==="reveal"&&(Object.keys(body).length!==1||!Object.hasOwn(body,"action")||
          body.action!=="reveal-next-fixture-line"))return send(400,{});
      const operation=queue.then(()=>active()?dispatch(action,{id:actor.id},body):null);
      queue=operation.catch(()=>{});
      const result=await operation;
      if(!active())return send(404,{});
      return result?send(200,result):send(result===undefined?400:409,{});
    }catch{return send(503,{});}
  });
  return Object.freeze({server,close:lane.close,expiresAt:config.expiresAt});
}
