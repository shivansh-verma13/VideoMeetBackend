// No production entrypoint imports this launcher. The TLS preview is a separate service.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createVideoMeetServer, readVideoMeetConfig } from "../server.js";
import { openAuthStore } from "../auth-store.js";
import { PRIVATE_AI_ORIGIN, createHostedAiPermit } from "../meeting-ai/private-staging-policy.js";
import {openPinnedFixtureAdapter,stagingVectorRecord} from "../meeting-ai/private-staging-atlas.js";
const hostUser="fictional-ai-host", guestUser="fictional-ai-guest";
const secureHash=/^[a-f0-9]{32}:[a-f0-9]{128}$/;
const invalid=()=>Error("Invalid isolated fictional Meeting AI staging configuration");

function verifyPrivateStageBoundary(env){
 if(env.VIDEOMEET_AI_PRIVATE_STAGING!=="true"||env.VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN!==PRIVATE_AI_ORIGIN||
   (env.RENDER_EXTERNAL_URL!==undefined&&env.RENDER_EXTERNAL_URL!==PRIVATE_AI_ORIGIN))throw invalid();
 for(const key of Object.keys(env))if(env[key]&&(key.startsWith("VIDEOMEET_PUBLIC_")||key.startsWith("VIDEOMEET_STAGING_")||
  key.startsWith("VIDEOMEET_NETLIFY_")||key.startsWith("VIDEOMEET_AUTH_")||key.startsWith("VIDEOMEET_BETA_")||
  key.includes("TURN_")||key==="VIDEOMEET_INVITE_BETA"))throw invalid();
}

export function verifyPrivateAiReviewEnv(env){
 verifyPrivateStageBoundary(env);
 const hashes=[env.VIDEOMEET_AI_PRIVATE_HOST_SCRYPT,env.VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT];
 if(hashes.some(x=>!secureHash.test(x??""))||hashes[0]===hashes[1])throw invalid();
 return hashes;
}

export function openPrivateAiReview(env,{uiDir=resolve("ui"),atlasAdapter}={}){
 const hashes=verifyPrivateAiReviewEnv(env);
 const dir=mkdtempSync(join(tmpdir(),"videomeet-private-ai-"));
 let store;
 try{
  const dbPath=join(dir,"disposable-fictional.sqlite");
  store=openAuthStore(dbPath);
  const [host,guest]=[hostUser,guestUser].map((user,i)=>{
   const [salt,key]=hashes[i].split(":").map(x=>Buffer.from(x,"hex"));
   return store.signup(user,user,salt,key).id;
  });
  const auth=readVideoMeetConfig({VIDEOMEET_AUTH_ENABLED:"true",VIDEOMEET_AUTH_ORIGIN:PRIVATE_AI_ORIGIN,
    VIDEOMEET_AUTH_DB_PATH:dbPath}).auth;
  const credentialPresent=typeof env.VIDEOMEET_AI_ATLAS_READONLY_URI==="string"&&!!env.VIDEOMEET_AI_ATLAS_READONLY_URI.trim();
  const permit=createHostedAiPermit(()=>!credentialPresent ? "atlas_not_configured" :
   typeof atlasAdapter?.isReady==="function"&&typeof atlasAdapter.embedLocal==="function"&&typeof atlasAdapter.search==="function"&&atlasAdapter.isReady()===true ? "ready" : "atlas_unavailable");
  const runtime=createVideoMeetServer({auth,uiDir},{authStore:store,meetingAIHostedPermit:permit,
   ...(credentialPresent&&atlasAdapter&&{meetingAIVector:{embedLocal:atlasAdapter.embedLocal,search:atlasAdapter.search}}),
   meetingAIFixture:{ownerId:host,participants:[host,guest],
    prior:{ownerId:host,dataset:"fictional",consent:"granted",revision:2,segments:[
     {meetingId:"past",segmentId:"venue",text:"The venue shortlist had two names."}]},
    current:stagingVectorRecord}});
  return {...runtime,async close(){try{await runtime.close();}finally{try{await atlasAdapter?.close?.();}finally{rmSync(dir,{force:true,recursive:true});}}}};
 }catch(e){store?.close();rmSync(dir,{force:true,recursive:true});throw e;}
}

export function privateAiStartupMode(env) {
 const diagnostic=env.VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC==="1";
 const reviewed=env.VIDEOMEET_PRIVATE_REVIEWED_WEB==="1";
 if(diagnostic&&reviewed)throw Error("Private review startup modes conflict");
 return reviewed ? "reviewed" : diagnostic ? "diagnostic" : "baseline";
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 let startupStep="isolated-baseline";
 try{
  let mode=privateAiStartupMode(process.env);
  if(mode==="reviewed"){
   startupStep="hosted-reviewed-boundary";
   verifyPrivateStageBoundary(process.env);
   startupStep="hosted-reviewed-release";
   const {startPrivateReviewedHostedStage}=await import("./start-private-reviewed-hosted-stage.mjs");
   const runtime=await startPrivateReviewedHostedStage(process.env);
   if(!runtime?.server?.listening)throw Error("Private reviewed rehearsal unavailable");
   console.log("Private reviewed meeting staging listener ready.");
   for(const signal of ["SIGTERM","SIGINT"])process.once(signal,()=>void runtime.close().catch(()=>{process.exitCode=1;}));
  }else if(mode==="diagnostic"){
   startupStep="staging-boundary";
   verifyPrivateStageBoundary(process.env);
   startupStep="diagnostic-module";
   const {openPrivateReviewedDiagnosticStage}=await import("./open-private-reviewed-diagnostic-stage.mjs");
   startupStep="diagnostic-fixture";
   const packageDir=resolve(".private-reviewed-assets");
   const runtime=await openPrivateReviewedDiagnosticStage({env:process.env,expectedCommit:process.env.VIDEOMEET_REVIEWED_INGRESS_EXPECTED_COMMIT,
     probeConfig:{directory:join(packageDir,"files"),manifestPath:join(packageDir,"manifest.json"),manifestSha256:"765a1ffe704348034c974509a7b24fe88f02256207b64c60f0193a642c352060",modelWire:join(packageDir,"model-wire")}});
   startupStep="diagnostic-listener";
   runtime.server.listen(Number(process.env.PORT||10000),"0.0.0.0",()=>console.log("Private read-only ingress diagnostic is listening."));
   for(const signal of ["SIGTERM","SIGINT"])process.once(signal,()=>void runtime.close().catch(()=>{process.exitCode=1;}));
  }else{
  let atlasAdapter;
  try {atlasAdapter=await openPinnedFixtureAdapter(process.env);}
  catch {console.warn("Private Meeting AI: pinned Atlas fixture not ready.");}
  const runtime=openPrivateAiReview(process.env,{atlasAdapter});
  runtime.server.listen(Number(process.env.PORT||5000),"0.0.0.0",()=>console.log("Private fictional Meeting AI staging listener ready."));
  for(const signal of ["SIGTERM","SIGINT"])process.once(signal,()=>runtime.close());
  }
 }catch(error){
  const code=error?.code;
  const failure=["VM_INGRESS_FIXTURE", "VM_INGRESS_TARGET", "VM_INGRESS_WINDOW", "VM_INGRESS_AUTH"].includes(code) ? code : "unspecified";
  console.error("Private Meeting AI staging startup failed ("+startupStep+"/"+failure+").");
  process.exitCode=1;
 }
}
