import express from "express";
import {netlifyCallSessionKey} from "../netlify-call-tickets.js";

const id=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function openPublicCallRoutes(scope, sessionUser,{allowKeep=false,sessionKey=netlifyCallSessionKey}={}) {
  const router=express.Router();
  const authenticate=async(req,res,next)=>{
    res.set("Cache-Control","no-store");
    const key=sessionKey(req);
    const user=key && await sessionUser(req);
    if(!user?.id)return res.sendStatus(401);
    res.locals.callActor={accountId:user.id,sessionKey:key};
    next();
  };
  router.get("/call",authenticate,async(req,res)=>{
    const scopeState=await scope.read(res.locals.callActor);
    return scopeState ? res.json(scopeState) : res.sendStatus(404);
  });
  router.post("/call-consent",authenticate,(req,res,next)=>req.is("application/json")?next():res.sendStatus(415),
    express.json({limit:"1kb",strict:true}),async(req,res)=>{
      const body=req.body;
      if(!body||Array.isArray(body)||Object.keys(body).sort().join(",")!=="consentVersion,optedIn,roomId"||
        typeof body.roomId!=="string"||!id.test(body.roomId)||typeof body.optedIn!=="boolean"||
        !Number.isSafeInteger(body.consentVersion)||body.consentVersion<0)return res.sendStatus(400);
      const scopeState=await scope.consent(res.locals.callActor,body);
      return scopeState ? res.json(scopeState) : res.sendStatus(409);
    });
  router.post("/call-speech",authenticate,(req,res,next)=>req.is("application/json")?next():res.sendStatus(415),
    express.json({limit:"4kb",strict:true}),async(req,res)=>{
      const b=req.body;
      if(!b||Array.isArray(b)||typeof b.roomId!=="string"||!id.test(b.roomId)||
        !Number.isSafeInteger(b.consentVersion)||b.consentVersion<0)return res.sendStatus(400);
      const keys=Object.keys(b).sort().join(",");
      const actor=res.locals.callActor;
      try{
        const result=b.operation==="confirm" && keys==="clientLineId,consentVersion,operation,roomId,text"
          ? await scope.appendReviewed(actor,b)
          : b.operation==="ask" && keys==="consentVersion,operation,question,roomId"
          ? await scope.answer(actor,b) : undefined;
        if(result===undefined)return res.sendStatus(400);
        return result?res.json(result):res.sendStatus(409);
      }catch{return res.sendStatus(503);}
    });
  if(allowKeep)router.post("/call-keep",authenticate,(req,res,next)=>req.is("application/json")?next():res.sendStatus(415),
    express.json({limit:"1kb",strict:true}),async(req,res)=>{
      const b=req.body;
      if(!b||Array.isArray(b)||Object.keys(b).sort().join(",")!=="approved,keepVersion,roomId,transcriptRevision"||
        typeof b.roomId!=="string"||!id.test(b.roomId)||typeof b.approved!=="boolean"||
        !Number.isSafeInteger(b.transcriptRevision)||b.transcriptRevision<1||!Number.isSafeInteger(b.keepVersion)||b.keepVersion<0)return res.sendStatus(400);
      const state=await scope.keep(res.locals.callActor,b);
      return state?res.json(state):res.sendStatus(409);
    });
  router.use((error,_req,res,_next)=>res.sendStatus(error.status===413?413:400));
  return router;
}

