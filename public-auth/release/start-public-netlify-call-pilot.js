import { publicAuthLaunchEnv } from "./start-public-auth.js";
import { createVideoMeetServer,readVideoMeetConfig } from "../server.js";
import { openMongoAuthStore } from "../mongo-auth-store.js";
import { loadOptionalNetlifyBatonPilot } from "../netlify-baton-runtime.js";

let authStore;
try {
  const env=publicAuthLaunchEnv(process.env);
  const config=readVideoMeetConfig(env);
  authStore=await openMongoAuthStore(config.auth.mongoUri,{mode:"public"});
  const netlifyCallPilot=await loadOptionalNetlifyBatonPilot({config,env,authStore});
  let publicMeetingLive, publicMeetingPrep;
  // A failed optional AI dependency must never interrupt the existing call pilot.
  if(env.VIDEOMEET_PUBLIC_MEETING_AI==="true" && netlifyCallPilot) {
    try {
      let rehearsalIds;
      if(env.VIDEOMEET_AI_REHEARSAL_ONLY==="true" || env.VIDEOMEET_AI_REHEARSAL_ACCOUNT_IDS) {
        const ids=(env.VIDEOMEET_AI_REHEARSAL_ACCOUNT_IDS||"").split(",").map(x=>x.trim());
        if(ids.length!==2 || new Set(ids).size!==2 || ids.some(id=>!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)))
          throw Error("Invalid rehearsal accounts.");
        rehearsalIds=new Set(ids);
      }
      let semantic;
      if (env.VIDEOMEET_SENTENCE_SEARCH !== "false") {
        try {
          const {loadSentenceSearch}=await import("../meeting-ai/sentence-search.mjs");
          semantic=await loadSentenceSearch();
        } catch {
          console.warn("Sentence model unavailable. Using confirmed lexical search.");
        }
      }
      const history=await authStore.openPublicReviewedHistory({semantic});
      let recaps;
      if (config.features && config.features.recapDrafts !== "off") {
        try { recaps=await authStore.openPublicRecapDrafts({history}); }
        catch { console.warn("Recap drafts unavailable. Calls and saved history remain available."); }
      }
      publicMeetingLive={enabled:true,history,rehearsalIds,semantic,recaps};
      publicMeetingPrep={enabled:true,tenantId:"public-videomeet",ledger:history,semantic,available:()=>true};
    } catch {
      console.warn("Public meeting AI unavailable. Existing calling remains available.");
    }
  }
  const runtime=createVideoMeetServer(config,{authStore,netlifyCallPilot,publicMeetingLive,publicMeetingPrep,publicNotesEnv:env});
  runtime.server.listen(Number(env.PORT||5000),"0.0.0.0");
  for(const sig of ["SIGINT","SIGTERM"])process.once(sig,()=>runtime.close());
} catch {
  await authStore?.close();
  console.error("VideoMeet isolated workspace failed to start.");
  process.exitCode=1;
}
