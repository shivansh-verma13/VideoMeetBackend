import express from "express";
import {createRepositoryLifecycle} from "./repository-lifecycle.js";

const methods=new Map([
 ["consent",["decision",b=>typeof b.decision==="boolean"]],
 ["before",["query",query]], ["during",["query",query]], ["answer",["query",query]], ["draft",["query",query]],
 ["start",[null,()=>true]], ["advanceFixture",[null,()=>true]], ["end",[null,()=>true]],
 ["reject",["proposalId",b=>typeof b.proposalId==="string"&&b.proposalId.length<=80]],
 ["notes-export",["proposalId,confirmation",b=>typeof b.proposalId==="string"&&/^[A-Za-z0-9_-]{8,80}$/.test(b.proposalId)&&b.confirmation==="copy-fictional-follow-up"]],
 ["approve",["proposalId,approved",b=>typeof b.proposalId==="string"&&b.proposalId.length<=80&&typeof b.approved==="boolean"]]
]);
function query(b){return typeof b.query==="string"&&b.query.trim().length>0&&b.query.length<=250;}
const errors=new Map([["not_owner",403],["not_participant",403],["consent_required",409],
 ["consent_closed",409],["phase_mismatch",409],["explicit_approval_required",409]]);
export function createMeetingAIRouter({fixture,dbPath,rank,vectorAdapter,fictionalNotesExporter,hostedPermit,sessionUser,sameOrigin}){
 const router=express.Router();
 const lifecycle=fixture?createRepositoryLifecycle(fixture,dbPath,{rank,vectorAdapter,fictionalNotesExporter}):null;
 const roleFor=id=>lifecycle&&fixture.participants.includes(id)?(id===fixture.ownerId?"host":"guest"):null;
 const noStore=(_req,res,next)=>{res.set("Cache-Control","no-store");next();};
 const permitted=req=>hostedPermit?true:["127.0.0.1","::1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress);
 const readiness=()=>hostedPermit?.readiness()??"ready";
 const rehearsal=hostedPermit?.evidenceMode==="lexical-fixture"?{evidenceMode:"lexical-fixture"}:{};
 router.use(noStore);
 router.get("/status",async(req,res)=>{
  if(!lifecycle||!permitted(req))return res.json({enabled:false,mode:"fictional",role:null});
  const user=await sessionUser(req);
  if(!user)return res.status(401).json({error:"sign_in_required"});
  const role=roleFor(user.id);
  const ready=readiness();
  if(hostedPermit&&role&&ready!=="ready")return res.json({enabled:false,mode:"fictional",role,reason:ready});
  return res.json({enabled:role!==null,mode:"fictional",role,
    ...(role!==null?rehearsal:{}),
    ...(role==="host"&&fictionalNotesExporter?{notesRehearsal:true}:{})});
 });
 router.post("/:action",async(req,res,next)=>{
  if(!lifecycle||!permitted(req)||!methods.has(req.params.action)||(req.params.action==="notes-export"&&!fictionalNotesExporter))return res.status(404).json({error:"not_found"});
  if(!sameOrigin(req,true))return res.status(403).json({error:"origin_required"});
  const user=await sessionUser(req);
  if(!user)return res.status(401).json({error:"sign_in_required"});
  if(!roleFor(user.id))return res.status(403).json({error:"not_participant"});
  if(readiness()!=="ready")return res.status(503).json({error:"staging_evidence_unavailable"});
  if(!req.is("application/json"))return res.status(415).json({error:"json_required"});
  res.locals.meetingAIUser=user.id;next();
 },express.json({limit:"4kb"}),async(req,res)=>{
  const {action}=req.params;
  const [list,validate]=methods.get(action),keys=list?list.split(","):[];
  const b=req.body;
  if(!b||Array.isArray(b)||typeof b!=="object"||Object.keys(b).length!==keys.length||
    !keys.every(k=>Object.hasOwn(b,k))||!validate(b))return res.status(400).json({error:"invalid_input"});
  if(readiness()!=="ready")return res.status(503).json({error:"staging_evidence_unavailable"});
  try{
    const arg=action==="consent"?b.decision:["approve","reject","notes-export"].includes(action)?b:b.query;
    const result=await lifecycle.invoke(res.locals.meetingAIUser,action,arg);
    if(readiness()!=="ready")return res.status(503).json({error:"staging_evidence_unavailable"});
    return res.json({result:result??null,...rehearsal});
  }catch(e){
    if(errors.has(e?.message))return res.status(errors.get(e.message)).json({error:e.message});
    return res.status(503).json({error:"pilot_unavailable"});
  }
 });
 router.use((err,_req,res,_next)=>{
  const status=err?.status===413?413:400;
  res.status(status).json({error:status===413?"request_too_large":"invalid_json"});
 });
 router.close=()=>lifecycle?.close();
 return router;
}
