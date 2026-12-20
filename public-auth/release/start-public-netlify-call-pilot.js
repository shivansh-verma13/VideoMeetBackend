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
      const history=await authStore.openPublicReviewedHistory();
      publicMeetingLive={enabled:true,history};
      publicMeetingPrep={enabled:true,tenantId:"public-videomeet",ledger:history,available:()=>true};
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
