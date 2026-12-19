// Reviewed-speech staging auth only. Reuses the shipped credential and
// session implementation without mounting signup or account management.
import {DatabaseSync} from "node:sqlite";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {authConfig,createAuthRouter} from "../auth.js";
import {openAuthStore} from "../auth-store.js";

const origin="https://videomeet-ai-staging.onrender.com";
const invited=[
  {id:"fictional-vm-review-owner",username:"fictional-ai-host"},
  {id:"fictional-vm-review-guest",username:"fictional-ai-guest"},
];
const verifier=/^[a-f0-9]{32}:[a-f0-9]{128}$/;
const permitted=new Set(["GET /session","POST /login","POST /logout"]);

export function openPrivateReviewedAuth({env,now=Date.now}={}) {
  if (env?.VIDEOMEET_AI_PRIVATE_STAGING!=="true" || env.VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN!==origin ||
      env.RENDER_SERVICE_ID!=="srv-dch86dmc6qcc73bsbqd0" || env.RENDER_EXTERNAL_URL!==origin ||
      env.RENDER_EXTERNAL_HOSTNAME!==new URL(origin).hostname ||
      Object.keys(env).some(name=>env[name] && /^VIDEOMEET_(PUBLIC|NETLIFY|BETA|AUTH|INVITE)_/.test(name)))
    throw Error("Invalid isolated reviewed authentication");
  const hashes=[env.VIDEOMEET_AI_PRIVATE_HOST_SCRYPT,env.VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT];
  if (hashes.some(hash=>typeof hash!=="string" || !verifier.test(hash)) || hashes[0]===hashes[1])
    throw Error("Invalid isolated reviewed accounts");
  const dir=mkdtempSync(join(tmpdir(),"vm-reviewed-auth-")),dbPath=join(dir,"fictional-auth.sqlite");
  let store,closed=false;
  try {
    store=openAuthStore(dbPath);
    const config=authConfig({VIDEOMEET_AUTH_ENABLED:"true",VIDEOMEET_AUTH_ORIGIN:origin,
      VIDEOMEET_AUTH_DB_PATH:dbPath});
    if (!config?.secure || config.publicSignup || config.mongoUri)throw Error("Invalid isolated reviewed authentication");
    // The stored account ID itself is stable across this fixture's restart.
    // This is not a mapping applied to cookies or outbound Notes payloads.
    const bootstrap=new DatabaseSync(dbPath);
    try {
      const insert=bootstrap.prepare("INSERT INTO accounts (key,username,id,salt,expected) VALUES (?,?,?,?,?)");
      for(const [index,{id,username}] of invited.entries()){
        const [salt,key]=hashes[index].split(":").map(x=>Buffer.from(x,"hex"));
        insert.run(username,username,id,salt,key);
      }
    }finally{bootstrap.close();}
    const accounts=invited.map(({id,username})=>{
      const row=store.account(username)?.user;
      if(row?.id!==id || row.username!==username)throw Error("Wrong seeded private account");
      return Object.freeze(row);
    });
    const router=createAuthRouter(config,{store,now});
    return Object.freeze({accounts:Object.freeze(accounts),sessionUser:router.sessionUser,
      mount(app) {
        app.use("/auth",(req,res,next)=>permitted.has(req.method+" "+req.path) ? next()
          : res.status(404).set("Cache-Control","no-store").json({available:false}),router);
      },
      close() {
        if(closed)return;closed=true;
        try { router.close(); } finally {rmSync(dir,{force:true,recursive:true});}
      },
    });
  } catch(error) {try{store?.close();}finally{rmSync(dir,{force:true,recursive:true});}throw error;}
}
