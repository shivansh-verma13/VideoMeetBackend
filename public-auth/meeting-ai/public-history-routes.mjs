import express from "express";

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function openPublicHistory(history,sessionUser){
  if(!history||!["locateRecentReviewedMeetings","readFinalizedSpeech","revoke"].every(k=>typeof history[k]==="function"))return null;
  const router=express.Router(), tenantId="public-videomeet";
  const actor=async req=>{
    const u=await sessionUser(req);
    return u?.id?{tenantId,accountId:u.id}:null;
  };
  router.get("/history",async(req,res)=>{
    try{
      const a=await actor(req);
      if(!a)return res.sendStatus(401);
      const [ref]=await history.locateRecentReviewedMeetings(a,1);
      const row=ref&&await history.readFinalizedSpeech(a,ref);
      if((await actor(req))?.accountId!==a.accountId)return res.sendStatus(401);
      if(!row)return res.json({recap:null});
      const verified=await history.readFinalizedSpeech(a,ref);
      if(!verified)return res.json({recap:null});
      // Only confirmed lines; no generated dates, speakers or commitments.
      return res.json({recap:{roomId:row.roomId,epoch:row.epoch,expiresAt:row.expiresAt,
        lines:verified.segments.slice(-8).map(({segmentId,text})=>({segmentId,text}))}});
    }catch{return res.sendStatus(503);}
  });
  router.post("/history-revoke",(req,res,next)=>req.is("application/json")?next():res.sendStatus(415),
    express.json({limit:"1kb",strict:true}),async(req,res)=>{
      try{
        const a=await actor(req),b=req.body;
        if(!a)return res.sendStatus(401);
        if(!b||Object.keys(b).sort().join(",")!=="epoch,roomId"||
          typeof b.roomId!=="string"||!uuid.test(b.roomId)||typeof b.epoch!=="string"||!uuid.test(b.epoch))return res.sendStatus(400);
        return await history.revoke(a,b)?res.sendStatus(204):res.sendStatus(404);
      }catch{return res.sendStatus(503);}
    });
  router.use((error,_req,res,_next)=>res.sendStatus(error.status===413?413:400));
  return router;
}
