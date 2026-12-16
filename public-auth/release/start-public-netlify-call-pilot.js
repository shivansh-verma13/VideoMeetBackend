import { publicAuthLaunchEnv } from "./start-public-auth.js";
import { createVideoMeetServer,readVideoMeetConfig } from "../server.js";
import { openMongoAuthStore } from "../mongo-auth-store.js";
import { configureNetlifyBatonPilot } from "../netlify-baton-runtime.js";

let authStore;
try {
  const env=publicAuthLaunchEnv(process.env);
  const config=readVideoMeetConfig(env);
  authStore=await openMongoAuthStore(config.auth.mongoUri,{mode:"public"});
  let netlifyCallPilot=null;
  try { netlifyCallPilot=await configureNetlifyBatonPilot({config,env,authStore}); }
  catch { console.warn("Public calling unavailable. Existing accounts remain available."); }
  const runtime=createVideoMeetServer(config,{authStore,netlifyCallPilot});
  runtime.server.listen(Number(env.PORT||5000),"0.0.0.0");
  for(const sig of ["SIGINT","SIGTERM"])process.once(sig,()=>runtime.close());
} catch {
  await authStore?.close();
  console.error("VideoMeet isolated workspace failed to start.");
  process.exitCode=1;
}
