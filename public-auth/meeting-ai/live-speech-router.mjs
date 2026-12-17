import express from "express";

const id = v => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
const pathActions = new Set(["scope","consent","lease","segments"]);

// Mount at /meeting-ai/live-speech only on a deliberately admitted HTTPS
// staging service. Nothing invokes this from the production entrypoint.
export function createLiveSpeechRouter({
  enabled = false, sameOrigin, sessionUser, admit, consentControl, contract,
} = {}) {
  if (enabled !== true) return null;
  if (![sameOrigin,sessionUser,admit,consentControl,contract?.lease,contract?.append]
      .every(fn=>typeof fn==="function")) throw new TypeError("Live speech routing requires trusted dependencies");
  const router = express.Router();
  router.use((_req,res,next)=>{res.setHeader("Cache-Control","no-store");next();});
  router.post("/:action", async(req,res,next)=>{
    if(!pathActions.has(req.params.action))return res.sendStatus(404);
    try {
      if(sameOrigin(req,true)!==true)return res.sendStatus(403);
      const user=await sessionUser(req);
      if(!id(user?.id))return res.sendStatus(401);
      if(await admit(user)!==true)return res.sendStatus(404);
      if(!req.is("application/json"))return res.sendStatus(415);
      res.locals.speechUser=user;
      next();
    } catch { return res.sendStatus(503); }
  },express.json({limit:"4kb"}),async(req,res)=>{
    const user=res.locals.speechUser,b=req.body,action=req.params.action;
    if(!b||typeof b!=="object"||Array.isArray(b))return res.sendStatus(400);
    try {
      let result;
      if(action==="scope" || action==="consent"){
        const change=action==="consent";
        if(Object.keys(b).length!==(change?3:0) ||
           (change&&(!id(b.roomId)||!id(b.epoch)||typeof b.granted!=="boolean")))return res.sendStatus(400);
        result=await consentControl({accountId:user.id,
          ...(change&&{expected:{roomId:b.roomId,epoch:b.epoch},granted:b.granted})});
      } else {
        result=await (action==="lease"?contract.lease(user,b):contract.append(user,b));
      }
      if(!result)return res.sendStatus(404);
      return res.json(result);
    } catch { return res.sendStatus(503); }
  });
  router.use((error,_req,res,_next)=>res.sendStatus(error?.status===413?413:400));
  return router;
}
