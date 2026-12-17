// Private staging entrypoint. Select explicit values without enumerating the
// provider process environment. Do not expose unrelated configuration to the
// isolated sender process or mutate the original staging settings.
import {spawn} from "node:child_process";
import {resolve} from "node:path";
import {fileURLToPath,pathToFileURL} from "node:url";

const allowed = Object.freeze([
  "RENDER","RENDER_SERVICE_ID","RENDER_EXTERNAL_HOSTNAME","RENDER_EXTERNAL_URL","PORT",
  "NOTES_REVIEW_SENDER_ENABLED","NOTES_REVIEW_RECEIVER_SERVICE_ID","NOTES_REVIEW_RECEIVER_ORIGIN",
  "NOTES_REVIEW_EXPIRES_AT","NOTES_REVIEW_PREPARE_KEY","NOTES_REVIEW_READ_KEY",
  "NOTES_REVIEW_VM_HOST_SCRYPT","NOTES_REVIEW_VM_GUEST_SCRYPT",
]);

export function selectPrivateSenderEnv(source) {
  const env = Object.create(null);
  for (const key of allowed) {
    if (!Object.hasOwn(source,key)) continue;
    const value=source[key];
    if (typeof value==="string") env[key]=value;
  }
  return env;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const env=selectPrivateSenderEnv(process.env);
  if (env.NOTES_REVIEW_SENDER_ENABLED!=="true") {
    console.error("Private fictional Notes sender was not started.");
    process.exitCode=1;
  } else {
    const child=spawn(process.execPath,[fileURLToPath(new URL("./start-private-notes-sender.mjs",import.meta.url))],{env,stdio:"inherit"});
    for (const signal of ["SIGINT","SIGTERM"]) process.once(signal,()=>child.kill(signal));
    child.once("exit",(code)=>{process.exitCode=code??1;});
    child.once("error",()=>{console.error("Private fictional Notes sender was not started.");process.exitCode=1;});
  }
}
