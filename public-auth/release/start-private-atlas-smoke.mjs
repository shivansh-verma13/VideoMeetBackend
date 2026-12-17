// Transient diagnostic for the already-isolated private Render staging service.
// The existing hosted review runs normally; this child never serves public traffic.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = name => fileURLToPath(new URL(name, import.meta.url));
const env = process.env;
const secrets = ["VIDEOMEET_SYNTHETIC_MONGO_URI","VIDEOMEET_SYNTHETIC_MONGO_HOST",
  "VIDEOMEET_SYNTHETIC_ATLAS_APPROVED","VIDEOMEET_SYNTHETIC_ATLAS_RUN_UNTIL"];
const backgroundEnv = Object.fromEntries(Object.entries(env).filter(([key])=>!secrets.includes(key)));
const web = spawn(process.execPath,[here("./start-private-ai-review.js")],{env:backgroundEnv,stdio:"inherit"});
const until = Date.parse(env.VIDEOMEET_SYNTHETIC_ATLAS_RUN_UNTIL ?? "");
const now = Date.now();
const permit = env.RENDER_SERVICE_ID === "srv-dch86dmc6qcc73bsbqd0" &&
  env.RENDER_EXTERNAL_URL === "https://videomeet-ai-staging.onrender.com" &&
  env.VIDEOMEET_AI_PRIVATE_STAGING === "true" && env.VIDEOMEET_SYNTHETIC_ATLAS_APPROVED === "yes" &&
  Number.isFinite(until) && until > now && until <= now + 900_000;
let smoke;
if (permit) {
  console.info("Synthetic Atlas diagnostic started on private staging.");
  smoke = spawn(process.execPath,[here("./smoke-synthetic-atlas.mjs")],{
    env:Object.fromEntries(secrets.map(key=>[key,env[key] ?? ""])),stdio:"inherit",
  });
  smoke.once("exit",code=>console.info("Synthetic Atlas diagnostic exit:",code ?? "terminated"));
  smoke.once("error",()=>console.error("Synthetic Atlas diagnostic could not start."));
} else console.info("Synthetic Atlas diagnostic is off.");
for (const signal of ["SIGTERM","SIGINT"]) process.once(signal,()=>{
  smoke?.kill(signal);
  web.kill(signal);
});
web.on("error",()=>{smoke?.kill();process.exitCode=1;});
web.on("exit",code=>{smoke?.kill();process.exitCode=code??1;});
