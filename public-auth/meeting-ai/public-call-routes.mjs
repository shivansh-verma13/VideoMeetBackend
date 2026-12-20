import express from "express";
import {netlifyCallSessionKey} from "../netlify-call-tickets.js";

const id=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function openPublicCallRoutes(scope, sessionUser) {
  const router=express.Router();
  const authenticate=async(req,res,next)=>{
    res.set("Cache-Control","no-store");
    const key=netlifyCallSessionKey(req);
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
  router.use((error,_req,res,_next)=>res.sendStatus(error.status===413?413:400));
  return router;
}

