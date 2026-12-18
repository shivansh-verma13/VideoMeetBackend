import {spawn} from "node:child_process";
import {fileURLToPath,pathToFileURL} from "node:url";
import {resolve} from "node:path";
import {privateSyntheticConfig} from "./private-synthetic-launch.mjs";

const allowed=Object.freeze([
  "RENDER_SERVICE_NAME","RENDER_SERVICE_ID","RENDER_EXTERNAL_URL","PORT",
  "VIDEOMEET_PRIVATE_SYNTHETIC_REHEARSAL","VIDEOMEET_PRIVATE_SYNTHETIC_EXPIRES_AT",
  "VIDEOMEET_PRIVATE_SYNTHETIC_HOST_SCRYPT","VIDEOMEET_PRIVATE_SYNTHETIC_GUEST_SCRYPT",
  "VIDEOMEET_PRIVATE_SYNTHETIC_MONGO_URI",
]);
const entry=fileURLToPath(new URL("./start-private-synthetic-review.mjs",import.meta.url));

export function pickPrivateSyntheticChildEnv(source){
  const env=Object.create(null);
  for(const key of allowed)if(Object.hasOwn(source,key)&&typeof source[key]==="string")env[key]=source[key];
  return env;
}

// Existing stage env values are never edited or copied into the child. In
// particular this has no spread of process.env and no shell expansion.
export function runIsolatedPrivateSyntheticReview(source,{start=spawn,now=Date.now}={}){
  const env=pickPrivateSyntheticChildEnv(source);
  if(!privateSyntheticConfig(env,now()))throw Error("Private synthetic review is disabled");
  return start(process.execPath,[entry],{env,stdio:"inherit",shell:false});
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const child=runIsolatedPrivateSyntheticReview(process.env);
    const forward=signal=>()=>{if(child.exitCode===null&&child.signalCode===null)child.kill(signal);};
    const handlers={SIGINT:forward("SIGINT"),SIGTERM:forward("SIGTERM")};
    for(const [signal,handler] of Object.entries(handlers))process.once(signal,handler);
    child.once("error",()=>{process.exitCode=1;});
    child.once("exit",(code,signal)=>{
      for(const [name,handler] of Object.entries(handlers))process.removeListener(name,handler);
      process.exitCode=code??(signal?1:0);
    });
  }catch{
    console.error("Isolated private synthetic review not started.");
    process.exitCode=1;
  }
}
