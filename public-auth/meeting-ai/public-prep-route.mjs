import express from "express";
import {createRetainedMeetingSearch} from "./retained-meeting-search.mjs";

const maxActive=8;
const id=x=>typeof x==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(x);

// Disabled unless a production deployment injects an approved reviewed-history
// reader. This module neither receives audio nor writes transcripts or notes.
export function openPublicPrep(candidate,{sessionUser,verifiedBrowser,now=Date.now}={}){
  if(candidate?.enabled!==true)return null;
  if(!id(candidate.tenantId)||[candidate.available,sessionUser,verifiedBrowser].some(f=>typeof f!=="function"))return null;
  let answer;
  try {answer=createRetainedMeetingSearch(candidate.ledger,{hybrid:candidate.hybrid,semantic:candidate.semantic});}
  catch{return null;}
  const active=new Set();
  const router=express.Router();
  const usable=()=>candidate.available()===true;
  router.post("/",async(req,res,next)=>{
    res.set("Cache-Control","no-store");
    try {
      if(!verifiedBrowser(req)||!usable())return res.sendStatus(404);
      const actor=await sessionUser(req);
      if(!id(actor?.id))return res.sendStatus(401);
      if(!req.is("application/json"))return res.sendStatus(415);
      res.locals.prepActor=actor.id;
      next();
    }catch{return res.sendStatus(404);}
  },express.json({limit:"2kb",strict:true}),async(req,res)=>{
    const body=req.body,accountId=res.locals.prepActor;
    if(!body||Array.isArray(body)||Object.keys(body).length!==1||!Object.hasOwn(body,"question")||
       typeof body.question!=="string"||!body.question.trim()||body.question.length>250)return res.sendStatus(400);
    if(active.size>=maxActive||active.has(accountId))return res.sendStatus(429);
    active.add(accountId);
    try {
      const start=now();
      const principal={accountId,tenantId:candidate.tenantId};
      const result=await answer(principal,body.question.trim());
      const session=await sessionUser(req);
      if(!usable()||session?.id!==accountId||now()-start>5000)return res.sendStatus(404);
      if(result.status==="cited_excerpts"){
        const checks=await Promise.all(result.evidence.map(async ({evidenceId,ref})=>{
          const row=await candidate.ledger.readFinalizedSpeech(principal,{
            roomId:ref.meetingId,epoch:ref.generation,revision:ref.revision
          });
          const quote=result.body.find(line=>line.evidenceIds.includes(evidenceId));
          return Boolean(quote&&row?.segments.some(line=>line.segmentId===ref.segmentId&&line.text===quote.text));
        }));
        if(!usable()||now()-start>5000)return res.sendStatus(404);
        if(checks.some(ok=>!ok))return res.json({status:"no_answer",reason:"insufficient_authorized_evidence",
          body:[],evidence:[],requiresApprovalForActions:true,actions:[],saved:false});
      }
      return res.json(result);
    }catch{return res.sendStatus(503);}
    finally{active.delete(accountId);}
  });
  router.use((error,_req,res,_next)=>res.sendStatus(error.status===413?413:400));
  return router;
}
