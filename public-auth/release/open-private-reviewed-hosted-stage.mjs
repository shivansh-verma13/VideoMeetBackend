// Candidate wiring for the private reviewed-caption rehearsal. Not imported
// by production. Never synthesizes media/accounts or serves outside this site.
import express from "express";
import {createServer} from "node:http";
import {Server} from "socket.io";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createDynamicStagingNotesSender} from "./dynamic-notes-sender.mjs";
import {mountRetainedNotesReview} from "../meeting-ai/retained-notes-review.js";
import {createRetainedDraftComposer} from "../meeting-ai/retained-draft-composer.mjs";
import {openPrivateReviewedAuth} from "./private-reviewed-auth.mjs";
import {openPrivateReviewedAssets} from "./private-reviewed-assets.mjs";
import {openPrivateCaptionTransfer,sendPrivateCaptionAsset} from "./private-caption-transfer.mjs";
import {openPrivateReviewedBaton} from "./private-reviewed-baton.mjs";
import {createPrivateReviewedMediaWindow} from "./private-reviewed-media-window.mjs";
import {createPrivateStageSignal} from "./private-stage-signal.mjs";
import {createPrivateReviewedRenderIngress} from "./private-render-reviewed-ingress.mjs";
import {createConsentLedger} from "../meeting-ai/private-reviewed-consent-ledger.mjs";
import {createVerifiedCallConsent} from "../meeting-ai/private-reviewed-call-consent.mjs";
import {createHostedCaptionAdmission} from "../meeting-ai/hosted-caption-admission.mjs";
import {createReviewedSpeechRoutes} from "../meeting-ai/reviewed-speech-routes.mjs";
import {scopeReviewedMongo} from "../meeting-ai/scoped-reviewed-mongo.mjs";
import {registerCallSignaling} from "../private-reviewed-signaling.js";

const tenantId="private-reviewed-video-fixture";
const exactRoutes=Object.freeze({consent:"consent","caption-feed":"feed","caption-lease":"lease",
  "review-confirm":"confirm",answer:"answer",capability:"capability","recap-consent":"retain",
  "retained-draft":"retainedDraft","retained-answer":"retainedAnswer"});
const appRoutes=new Set(["/screening/sign-in","/screening/live","/screening/my-workspace"]);
const ledgerFns=["findOne","insertOne","replaceOne"];
const transportFns=["issueTicket","issueLease","consumeTicket","isEligible","getSharedDeadline","release","close"];

export async function openPrivateReviewedHostedStage({env,evidence,assetConfig,collection,relay,approvedFreeUsage,notes,now=Date.now}={}){
  if(env?.VIDEOMEET_PRIVATE_REVIEWED_WEB!=="1")return null;
  const ingress=createPrivateReviewedRenderIngress({env,evidence,expectedAssetManifestSha256:assetConfig?.manifestSha256,now});
  if(!ingress.active() || env.VIDEOMEET_AI_HOSTED_CAPTIONS!=="true" ||
      !ledgerFns.every(name=>typeof collection?.[name]==="function"))throw Error("Reviewed private stage dependencies missing");
  const assets=await openPrivateReviewedAssets(assetConfig);
  const wire=assetConfig?.modelWire ? await openPrivateCaptionTransfer({sidecarRoot:assetConfig.modelWire,entries:assets.entries()}) : null;
  if (assets.fingerprint!==ingress.assetManifestSha256||!ingress.active())throw Error("Reviewed private stage expired");
  const auth=openPrivateReviewedAuth({env,now});
  let signaling,io,expiry,approvalDir,closeApproval,sender;
  const closeNotes=()=>{
    sender?.close();closeApproval?.();
    if(approvalDir)rmSync(approvalDir,{recursive:true,force:true});
  };
  try{
    const accountIds=new Set(auth.accounts.map(row=>row.id));
    const sessionUser=async req=>{
      if(!ingress.active())return null;
      const user=await auth.sessionUser(req);
      return ingress.active() && accountIds.has(user?.id) ? user : null;
    };
    const privateRelay=relay??openPrivateReviewedBaton({env,accounts:auth.accounts,approvedFreeUsage,
      endsAt:ingress.endsAt,now,
      reserveMediaWindow:createPrivateReviewedMediaWindow({collection,endsAt:ingress.endsAt,now})});
    if(!privateRelay)throw Error("Private reviewed relay not enabled");
    signaling=createPrivateStageSignal({env,accounts:auth.accounts,sessionUser,deadline:ingress.endsAt,now,
      project:privateRelay.project,verifyPrivateRelay:privateRelay.verifyPrivateRelay,issueRelay:privateRelay.issueRelay,
      verifyIngress:(req,kind)=>kind==="post" ? ingress.browserMutation(req) : kind==="socket" && ingress.websocket(req)});
    if(!ingress.active()||!transportFns.every(name=>typeof signaling?.[name]==="function"))
      throw Error("Reviewed signaling transport unavailable");
    const ledger=createConsentLedger(scopeReviewedMongo(collection,tenantId),{now});
    const bridge=createVerifiedCallConsent({ledger,now,findVerifiedScope:async ids=>
      ingress.active()&&ids.length===2&&new Set(ids).size===2&&ids.every(id=>accountIds.has(id)) ?
        {tenantId,accountIds:ids,fictional:true} : null});
    const admission=createHostedCaptionAdmission({env,now,fictionalAccounts:auth.accounts,
      readTrustedCall:bridge.readHostedCaptionScope,hostedIngress:ingress});
    if(env.NOTES_REVIEW_SENDER_ENABLED==="true"){
      if(Number(env.NOTES_REVIEW_EXPIRES_AT)>ingress.endsAt)throw Error("Notes review exceeds approved staging window");
      sender=createDynamicStagingNotesSender({env,receiverApproval:notes?.receiverApproval,state:notes?.state,
        withExactFictionalOwnerRecap:bridge.withExactFictionalOwnerRecap,verifyIngress:ingress.serverRead,now,
        report:code=>console.info("Private Notes handoff:",code),
        ...(notes?.fetcher && {fetcher:notes.fetcher})});
    }
    const routes=createReviewedSpeechRoutes({admission,sessionUser,ledger,verifiedCallConsent:bridge,
      observedIngress:ingress.browserMutation,reviewedOnly:true,notesAvailable:Boolean(sender),
      retainedSearch:{principalFor:user=>ingress.active()&&accountIds.has(user?.id)?
        {tenantId,accountId:user.id}:null},now});
    const app=express();app.disable("x-powered-by");
    const server=createServer(app);
    io=new Server(server,{transports:["websocket"],serveClient:false,
      allowRequest:(req,done)=>done(null,ingress.websocket(req))});
    const bindings=new WeakMap();
    io.use(async(socket,next)=>{
      try {
        const bind=ingress.websocket(socket.request) && await signaling.consumeTicket(socket.request,socket.handshake.auth?.ticket);
        if(!bind||!accountIds.has(bind.userId)||!ingress.active()){
          if(bind)signaling.release(bind);
          return next(Error("Private call unavailable"));
        }
        bindings.set(socket,bind);
        socket.data.userId=bind.userId;
        return next();
      }catch{return next(Error("Private call unavailable"));}
    });
    io.on("connection",socket=>{
      socket.on("disconnect",()=>{const binding=bindings.get(socket);bindings.delete(socket);if(binding)signaling.release(binding);});
      socket.use(async(_data,next)=>{
      try{
        const user=await sessionUser(socket.request);
        if(user?.id===socket.data.userId&&ingress.active())return next();
      }catch{}
      socket.disconnect(true);
      });
    });
    registerCallSignaling(io,{now,isEligible:async socket=>ingress.active()&&accountIds.has(socket.data.userId)&&
      Boolean(await signaling.isEligible(socket.request,bindings.get(socket))),getSharedDeadline:(left,right)=>{
        const cutoff=signaling.getSharedDeadline(bindings.get(left),bindings.get(right));
        return Number.isSafeInteger(cutoff) ? Math.min(cutoff,ingress.endsAt,now()+240000) : now();
      },verifiedCallConsent:bridge,endApprovedReviewRecap:call=>ingress.active()?bridge.finishFictionalRecap(call):bridge.ended(call)});

    const deny=res=>res.status(404).json({available:false});
    const parse=express.json({limit:"8kb",strict:true});
    app.use((req,res,next)=>{
      const notesForm=Boolean(sender)&&req.method==="GET"&&req.path==="/screening/my-workspace";
      res.set({"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":notesForm?"strict-origin":"no-referrer",
        "Content-Security-Policy":"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' wss://videomeet-ai-staging.onrender.com; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; worker-src 'self'; form-action 'self'"+(notesForm?" https://videomeet-notes-rehearsal.onrender.com":"")+"; base-uri 'none'"});
      return next();
    });
    app.get("/healthz",(_req,res)=>res.json({ok:true}));
    sender?.mountRead(app);
    const usual=(req,res,next)=>{
      const seen=req.method==="GET" ? ingress.browserAsset(req) : ingress.browserMutation(req);
      return seen ? next() : deny(res);
    };
    app.use((req,res,next)=>usual(req,res,next));
    // Auth's own allowlist denies signup and account management.
    auth.mount(app);
    const signalRoute=operation=>async(req,res)=>{
      try {
        if(!req.body||Array.isArray(req.body)||typeof req.body!=="object"||Object.keys(req.body).length)return deny(res);
        if(!await sessionUser(req))return deny(res);
        const result=await operation(req);
        return result&&ingress.active()?res.json(result):deny(res);
      }catch{return deny(res);}
    };
    app.post("/__private-review/socket-ticket",parse,signalRoute(async req=>{
      const result=await signaling.issueTicket(req);
      return result?.status===200 ? {ticket:result.ticket} : null;
    }));
    app.post("/__private-review/relay-lease",parse,signalRoute(async req=>{
      const result=await signaling.issueLease(req);
      return result?.status===200 && Array.isArray(result.config?.iceServers) ?
        {readyAt:result.readyAt,expiresAt:result.expiresAt,iceServers:result.config.iceServers} : null;
    }));
    for(const [path,handler] of Object.entries(exactRoutes))app.post("/meeting-ai/speech/"+path,parse,routes[handler]);
    if(sender){
      approvalDir=mkdtempSync(join(tmpdir(),"vm-reviewed-approvals-"));
      closeApproval=mountRetainedNotesReview({app,path:join(approvalDir,"approvals.sqlite"),requireLocalOrigin:usual,
        parseSpeech:parse,sessionUser,verifiedCallConsent:bridge,draftRetained:createRetainedDraftComposer(ledger),
        now,handoff:sender});
    }
    app.get(/^\/(?:screening\/[^/]+|__private-react-review\/assets\/.+|__caption-review\/.+|caption-model-files\/.+|__private-review\/notices\/.+)$/,
      async(req,res)=>{
        try{
          const page=appRoutes.has(req.path);
          const selected=assets.lookup(page?"/__private-react-review/index.html":req.path);
          if (!selected)return deny(res);
          if (req.path!=="/screening/sign-in" && !req.path.startsWith("/__private-react-review/assets/") &&
              !await sessionUser(req))return deny(res);
          if(!ingress.browserAsset(req))return deny(res);
          return sendPrivateCaptionAsset(req,res,selected,wire);
        }catch{return deny(res);}
      });
    app.use((_req,res)=>deny(res));
    expiry=setTimeout(()=>io.disconnectSockets(true),Math.max(0,ingress.endsAt-now()));expiry.unref?.();
    let closed=false;
    return Object.freeze({server,async close(){
      if(closed)return;closed=true;clearTimeout(expiry);
      try{await io.close();} finally{try{await signaling.close();}finally{try{closeNotes();}finally{auth.close();}}}
    }});
  }catch(error){clearTimeout(expiry);try{await io?.close();}finally{try{await signaling?.close?.();}finally{try{closeNotes();}finally{auth.close();}}}throw error;}
}
