import express from "express";
import {validKey,preparePath,readPath,notesApiOrigin,notesOrigin,signedPost,verifySigned,proposalScope,proposalFor} from "./public-notes-transport.mjs";

export function createPublicNotesExport({env,history,sessionUser,fetcher=fetch,now=Date.now}) {
  const prepareKey=env.VIDEOMEET_NOTES_PREPARE_KEY,readKey=env.VIDEOMEET_NOTES_READ_KEY;
  if(env.VIDEOMEET_PUBLIC_NOTES_EXPORT!=="true"||!validKey(prepareKey)||!validKey(readKey)||prepareKey===readKey||
    !history?.readOwnerFinalizedSpeech||typeof sessionUser!=="function")return null;
  async function current(owner,proposalId) {
    const scope=proposalScope(proposalId);
    if(!scope||typeof owner!=="string"||!owner)return null;
    const actor={tenantId:"public-videomeet",accountId:owner};
    const result=await history.readOwnerFinalizedSpeech(actor,scope);
    if(!result||result.expiresAt<=now())return null;
    const lines=result.segments.slice(-8);
    if(!lines.length)return null;
    return {userId:owner,proposalId,status:"approved",title:"VideoMeet confirmed recap",
      body:lines.map(line=>line.text).join("\n"),sources:lines.map(line=>({meetingId:scope.roomId,segmentId:line.segmentId})),
      expiresAt:result.expiresAt};
  }
  const router=express.Router(),readRouter=express.Router();
  router.post("/history-export",express.json({limit:"1kb"}),async(req,res)=>{
    res.set("Cache-Control","no-store");
    try {
      const user=await sessionUser(req),body=req.body;
      if(!user?.id)return res.sendStatus(401);
      if(!body||Object.keys(body).sort().join(",")!=="epoch,revision,roomId")return res.sendStatus(400);
      const proposalId=proposalFor(body),approved=await current(user.id,proposalId);
      if(!approved)return res.sendStatus(404);
      const result=await signedPost(notesApiOrigin,preparePath,prepareKey,{owner:user.id,proposalId},fetcher,now);
      if(!result||result.consentUrl!==notesOrigin+"/export/meeting"||typeof result.proof!=="string"||
        !/^[A-Za-z0-9_-]{43}$/.test(result.proof)||!Number.isSafeInteger(result.expiresAt)||result.expiresAt<=now()||
        result.expiresAt>approved.expiresAt||(await sessionUser(req))?.id!==user.id||!await current(user.id,proposalId))return res.sendStatus(503);
      res.json({proof:result.proof,consentUrl:result.consentUrl,expiresAt:result.expiresAt});
    }catch{res.sendStatus(503);}
  });
  readRouter.post(readPath,express.raw({type:"application/json",limit:"1kb"}),async(req,res)=>{
    res.set("Cache-Control","no-store");
    try {
      const payload=verifySigned(req,readKey,readPath,now);
      if(!payload||Object.keys(payload).sort().join(",")!=="owner,proposalId")return res.sendStatus(403);
      const result=await current(payload.owner,payload.proposalId);
      return result?res.json(result):res.sendStatus(404);
    }catch{return res.sendStatus(503);}
  });
  return {notesOrigin,router,readRouter};
}
