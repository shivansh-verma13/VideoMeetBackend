// Dedicated fictional-only Notes rehearsal. Never imported by production or
// the existing Render preview launcher. No live signaling or Atlas access.
import express from "express";
import {mkdtempSync,rmSync} from "node:fs";
import {createServer} from "node:http";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath,pathToFileURL} from "node:url";
import {authConfig,createAuthRouter} from "../../auth.js";
import {openAuthStore} from "../../auth-store.js";
import {createConsentLedger} from "./consent-ledger.mjs";
import {openFictionalConsentCollection} from "./fictional-consent-sqlite.mjs";
import {createVerifiedCallConsent} from "./verified-call-consent.mjs";
import {createRetainedDraftComposer} from "./retained-draft-composer.mjs";
import {mountRetainedNotesReview} from "./retained-notes-review.js";
import {openLocalNotesState} from "./local-notes-state.mjs";
import {NOTES_REVIEW_VIDEO_ORIGIN,createHostedFictionalNotesSender,hostedFictionalNotesConfig} from "./hosted-fictional-notes-transport.mjs";

const host=new URL(NOTES_REVIEW_VIDEO_ORIGIN).host;
const usernames=["fictional-ai-host","fictional-ai-guest"];
const [owner,guest]=["fictional-vm-review-owner","fictional-vm-review-guest"];
const fixtureLine="The fictional project Orchard will review the paper prototype on Friday.";
const validCredential=/^[a-f0-9]{32}:[a-f0-9]{128}$/;

async function seedExactFictionalRecap(owner,guest,ledger,now) {
  const names=[owner,guest];
  const verified=createVerifiedCallConsent({ledger,now,findVerifiedScope:async ids=>
    ids.length===2&&names.every(id=>ids.includes(id)) ? {tenantId:"disposable-notes-rehearsal",accountIds:ids,fictional:true}:null});
  // Fixture-only provenance. These synthetic participants and this invented
  // sentence are preconsented sample data, never presented as real human consent.
  const call={id:"sealed-orchard-fixture",answered:true,expiresAt:now()+30_000};
  await verified.answered(call,...names.map(userId=>({connected:true,data:{userId}})));
  const initial=await verified.fictionalControl({accountId:owner});
  const refs={roomId:initial.roomId,epoch:initial.epoch};
  for(const accountId of names)if(!await verified.fictionalControl({accountId,expected:refs,granted:true}))throw Error("Invalid fictional fixture");
  for(const accountId of names)if(!await verified.allowFictionalRecap({accountId,...refs}))throw Error("Invalid fictional fixture");
  if(!await ledger.appendSpeech({tenantId:"disposable-notes-rehearsal",accountId:owner},
    {...refs,streamId:"fictional-script",ordinal:0,text:fixtureLine}))throw Error("Invalid fictional fixture");
  const finalized=await verified.finishFictionalRecap(call);
  if(!finalized)throw Error("Invalid fictional fixture");
  return {verified,recap:{...refs,revision:finalized.revision}};
}

export async function openPrivateNotesSender(env,{now=Date.now,fetcher=globalThis.fetch}={}) {
  const config=hostedFictionalNotesConfig(env,now);
  if(!config)return null;
  const hashes=[env.NOTES_REVIEW_VM_HOST_SCRYPT,env.NOTES_REVIEW_VM_GUEST_SCRYPT];
  if(hashes.some(x=>typeof x!=="string"||!validCredential.test(x))||hashes[0]===hashes[1])throw Error("Expected distinct fictional credentials");
  const dir=mkdtempSync(join(tmpdir(),"vm-private-notes-sender-"));
  let authStore,state,consentStore,closeApproval;
  try{
    const dbPath=join(dir,"auth.sqlite");
    authStore=openAuthStore(dbPath);
    consentStore=openFictionalConsentCollection(join(dir,"consent.sqlite"));
    const ledger=createConsentLedger(consentStore,{now});
    const {verified,recap}=await seedExactFictionalRecap(owner,guest,ledger,now);
    state=openLocalNotesState(join(dir,"service.sqlite"));
    const handoff=createHostedFictionalNotesSender({config,state,ownerId:owner,exactRecap:recap,fetcher,now});
    const isolatedAuth=authConfig({VIDEOMEET_AUTH_ENABLED:"true",VIDEOMEET_AUTH_ORIGIN:NOTES_REVIEW_VIDEO_ORIGIN,
      VIDEOMEET_AUTH_DB_PATH:dbPath,VIDEOMEET_AUTH_ACCOUNTS_JSON:JSON.stringify(usernames.map((username,i)=>({username,scrypt:hashes[i]})))});
    // Fixed synthetic identity pins both services. Production auth IDs are
    // never loaded; signup routes are not registered by this launcher.
    isolatedAuth.accounts.get(usernames[0]).user.id=owner;
    isolatedAuth.accounts.get(usernames[1]).user.id=guest;
    const auth=createAuthRouter(isolatedAuth,{store:authStore,now});
    const app=express().disable("x-powered-by");
    function boundary(req,res,next){
      res.set({"Cache-Control":"no-store","X-Robots-Tag":"noindex, nofollow, noarchive","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff"});
      if(!config.active()||req.get("host")!==host)return res.sendStatus(404);
      return next();
    }
    function exactBrowser(req,res,next){
      if(req.get("origin")!==NOTES_REVIEW_VIDEO_ORIGIN||req.get("sec-fetch-site")!=="same-origin")return res.sendStatus(403);
      return next();
    }
    app.get("/healthz",(_req,res)=>res.sendStatus(config.active()?204:503));
    app.use(boundary);
    const authPaths=new Set(["POST /login","POST /logout","GET /session"]);
    app.use("/auth",(req,res,next)=>{
      if(!authPaths.has(req.method+" "+req.path))return res.sendStatus(404);
      if(req.method==="POST")return exactBrowser(req,res,next);
      return next();
    },auth);
    handoff.mountRead(app);
    const screenAssets={"/notes-rehearsal":"index.html","/notes-rehearsal/screen.css":"screen.css",
      "/notes-rehearsal/screen.mjs":"screen.mjs","/notes-rehearsal/popup-session.mjs":"popup-session.mjs"};
    for(const [path,asset] of Object.entries(screenAssets))app.get(path,(_req,res)=>res.set({
      "Content-Security-Policy":"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      "Cross-Origin-Opener-Policy":"same-origin-allow-popups",
    }).sendFile(fileURLToPath(new URL("./notes-sender-page/"+asset,import.meta.url))));

    const scopeReader={
      withExactFictionalOwnerRecap(ownerId,expected,read){
        if(!config.active()||ownerId!==owner)return null;
        return verified.withExactFictionalOwnerRecap(owner,expected,(principal,refs,snapshot,{expiresAt})=>
          config.active() ? read(principal,refs,snapshot,{expiresAt:Math.min(expiresAt,config.expiresAt)}):null);
      },
    };
    const sessionUser=async req=>{
      const user=await auth.sessionUser(req);
      return config.active()&&user?.id===owner ? user : null;
    };
    app.post("/meeting-ai/speech/notes-review/scope",exactBrowser,express.json({limit:"1kb"}),async(req,res)=>{
      if(!await sessionUser(req) || !req.body || Object.keys(req.body).length!==0)return res.sendStatus(404);
      return res.json({mode:"fictional-review",recap,expiresAt:config.expiresAt});
    });
    closeApproval=mountRetainedNotesReview({app,path:join(dir,"approval.sqlite"),requireLocalOrigin:exactBrowser,
      parseSpeech:express.json({limit:"2kb"}),sessionUser,verifiedCallConsent:scopeReader,
      draftRetained:createRetainedDraftComposer(ledger),now,handoff});
    const server=createServer({requestTimeout:10_000,headersTimeout:10_000,keepAliveTimeout:3_000},app);
    let closed=false;
    async function close(){
      if(closed)return;closed=true;
      await new Promise(finish=>{
        if(!server.listening)return finish();
        server.close(finish);
        server.closeAllConnections();
      });
      try{closeApproval();state.close();consentStore.close();await auth.close();}finally{rmSync(dir,{recursive:true,force:true});}
    }
    return {server,close,expiresAt:config.expiresAt};
  }catch(error){closeApproval?.();state?.close();consentStore?.close();await authStore?.close();rmSync(dir,{recursive:true,force:true});throw error;}
}
if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    const runtime=await openPrivateNotesSender(process.env);
    if(!runtime)throw Error("Review disabled");
    runtime.server.listen(Number(process.env.PORT||10000),"0.0.0.0",()=>console.log("Private fictional Notes sender ready."));
    const expiry=setTimeout(()=>runtime.close(),Math.max(0,runtime.expiresAt-Date.now()));
    expiry.unref();
    for(const name of ["SIGTERM","SIGINT"])process.once(name,()=>{clearTimeout(expiry);void runtime.close();});
  }catch{console.error("Private fictional Notes sender was not started.");process.exitCode=1;}
}
