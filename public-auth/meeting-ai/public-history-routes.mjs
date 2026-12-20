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
      const refs=(await history.locateRecentReviewedMeetings(a,6)).slice(0,6);
      const ownerAccess=await Promise.all(refs.map(async ref=>
        typeof history.readOwnerFinalizedSpeech==="function" &&
        Boolean(await history.readOwnerFinalizedSpeech(a,ref))));
      if((await actor(req))?.accountId!==a.accountId)return res.sendStatus(401);
      // Re-read only after all optional ownership lookups. A withdrawal during
      // those lookups must not release an older retained snapshot.
      const rows=await Promise.all(refs.map(ref=>history.readFinalizedSpeech(a,ref)));
      const recaps=rows.flatMap((row,index)=>row?[{
        roomId:row.roomId,epoch:row.epoch,revision:row.revision,canExport:ownerAccess[index],expiresAt:row.expiresAt,
        lines:row.segments.slice(-8).map(({segmentId,text})=>({segmentId,text}))
      }]:[]);
      return res.json({recap:recaps[0]??null,recaps});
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
