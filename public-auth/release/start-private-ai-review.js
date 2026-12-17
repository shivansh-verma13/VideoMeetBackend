// No production entrypoint imports this launcher. The TLS preview is a separate service.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createVideoMeetServer, readVideoMeetConfig } from "../server.js";
import { openAuthStore } from "../auth-store.js";
import { PRIVATE_AI_ORIGIN, createHostedAiPermit } from "../meeting-ai/private-staging-policy.js";
import {openPinnedFixtureAdapter,stagingVectorRecord} from "../meeting-ai/private-staging-atlas.js";
import {createPrivateLiveSpeech,maxReviewMs} from "../meeting-ai/private-live-speech.mjs";
const hostUser="fictional-ai-host", guestUser="fictional-ai-guest";
const secureHash=/^[a-f0-9]{32}:[a-f0-9]{128}$/;
const invalid=()=>Error("Invalid isolated fictional Meeting AI staging configuration");

function readLiveReviewDeadline(env,now=Date.now){
 const raw=env.VIDEOMEET_AI_PRIVATE_LIVE_REVIEW_UNTIL;
 if(!raw)return null;
 const deadline=Date.parse(raw);
 if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw)||
    !Number.isSafeInteger(deadline)||new Date(deadline).toISOString()!==raw||
    deadline>now()+maxReviewMs||
    env.VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE!=="lexical-fixture")throw invalid();
 return deadline<=now()?null:deadline;
}

export function verifyPrivateAiReviewEnv(env){
 if(env.VIDEOMEET_AI_PRIVATE_STAGING!=="true"||env.VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN!==PRIVATE_AI_ORIGIN||
   (env.RENDER_EXTERNAL_URL!==undefined&&env.RENDER_EXTERNAL_URL!==PRIVATE_AI_ORIGIN))throw invalid();
 for(const key of Object.keys(env))if(env[key]&&(key.startsWith("VIDEOMEET_PUBLIC_")||key.startsWith("VIDEOMEET_STAGING_")||
  key.startsWith("VIDEOMEET_NETLIFY_")||key.startsWith("VIDEOMEET_AUTH_")||key.startsWith("VIDEOMEET_BETA_")||
  key.includes("TURN_")||key==="VIDEOMEET_INVITE_BETA"))throw invalid();
 const evidenceMode=env.VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE||"atlas-fixture";
 if(!["atlas-fixture","lexical-fixture"].includes(evidenceMode)||
  (evidenceMode==="lexical-fixture"&&(env.VIDEOMEET_AI_ATLAS_READONLY_URI||env.VIDEOMEET_AI_ATLAS_FIXTURE_SHA256)))throw invalid();
 readLiveReviewDeadline(env);
 const hashes=[env.VIDEOMEET_AI_PRIVATE_HOST_SCRYPT,env.VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT];
 if(hashes.some(x=>!secureHash.test(x??""))||hashes[0]===hashes[1])throw invalid();
 return hashes;
}

export function openPrivateAiReview(env,{uiDir=resolve("ui"),atlasAdapter}={}){
 const hashes=verifyPrivateAiReviewEnv(env);
 const evidenceMode=env.VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE||"atlas-fixture";
 if(evidenceMode==="lexical-fixture"&&atlasAdapter)throw invalid();
 const dir=mkdtempSync(join(tmpdir(),"videomeet-private-ai-"));
 let store, privateLiveSpeech;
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
  const permit=createHostedAiPermit(()=>evidenceMode==="lexical-fixture" ? "ready" : !credentialPresent ? "atlas_not_configured" :
   typeof atlasAdapter?.isReady==="function"&&typeof atlasAdapter.embedLocal==="function"&&typeof atlasAdapter.search==="function"&&atlasAdapter.isReady()===true ? "ready" : "atlas_unavailable",{evidenceMode});
  const expiresAt=readLiveReviewDeadline(env);
  if(expiresAt)privateLiveSpeech=createPrivateLiveSpeech({accountIds:[host,guest],expiresAt});
  const runtime=createVideoMeetServer({auth,uiDir},{authStore:store,meetingAIHostedPermit:permit,privateLiveSpeech,
   ...(credentialPresent&&atlasAdapter&&{meetingAIVector:{embedLocal:atlasAdapter.embedLocal,search:atlasAdapter.search}}),
   meetingAIFixture:{ownerId:host,participants:[host,guest],
    prior:{ownerId:host,dataset:"fictional",consent:"granted",revision:2,segments:[
     {meetingId:"past",segmentId:"venue",text:"The venue shortlist had two names."}]},
    current:evidenceMode==="lexical-fixture" ? {
      ...stagingVectorRecord,revision:4,segments:[...stagingVectorRecord.segments,{
        meetingId:"today",segmentId:"launch-check",text:"Action: verify the fictional moon sail launch checklist."
      }],
    } : stagingVectorRecord}});
  return {...runtime,async close(){try{privateLiveSpeech?.close();await runtime.close();}finally{try{await atlasAdapter?.close?.();}finally{rmSync(dir,{force:true,recursive:true});}}}};
 }catch(e){privateLiveSpeech?.close();store?.close();rmSync(dir,{force:true,recursive:true});throw e;}
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 try{
  verifyPrivateAiReviewEnv(process.env);
  let atlasAdapter;
  try {if(process.env.VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE!=="lexical-fixture")atlasAdapter=await openPinnedFixtureAdapter(process.env);}
  catch {console.warn("Private Meeting AI: pinned Atlas fixture not ready.");}
  const stagedBuild=resolve("ui-private-live-review");
  const runtime=openPrivateAiReview(process.env,{atlasAdapter,...(existsSync(stagedBuild)&&{uiDir:stagedBuild})});
  runtime.server.listen(Number(process.env.PORT||5000),"0.0.0.0",()=>console.log("Private fictional Meeting AI staging listener ready."));
  for(const signal of ["SIGTERM","SIGINT"])process.once(signal,()=>runtime.close());
 }catch{
  console.error("Private Meeting AI staging startup failed; check isolated hostname, accounts, and built UI.");
  process.exitCode=1;
 }
}
