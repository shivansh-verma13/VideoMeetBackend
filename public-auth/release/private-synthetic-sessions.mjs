import {createHash} from "node:crypto";
import express from "express";
import {authConfig,createAuthRouter} from "../auth.js";
import {createPrivateSyntheticHttp,reviewPrefix} from "./private-synthetic-http.mjs";
import {privateSyntheticConfig} from "./private-synthetic-launch.mjs";

const identities=[
  {username:"fictional-ai-host",id:"fictional-vm-review-owner",key:"VIDEOMEET_PRIVATE_SYNTHETIC_HOST_SCRYPT"},
  {username:"fictional-ai-guest",id:"fictional-vm-review-guest",key:"VIDEOMEET_PRIVATE_SYNTHETIC_GUEST_SCRYPT"},
];
const scryptHash=/^[a-f0-9]{32}:[a-f0-9]{128}$/;

// Explicit review composition. Nothing is seeded into the public store and
// there is no .listen() here. The outer HTTP handler checks exact origin/host.
export async function createPrivateSyntheticHttpWithSessions({env,now=Date.now,requireHttpsIngress=false,mongoClient}={}){
  const config=privateSyntheticConfig(env,now());
  if(!config)return null;
  const hashes=identities.map(({key})=>env[key]);
  if(hashes.some(hash=>typeof hash!=="string"||!scryptHash.test(hash))||new Set(hashes).size!==2)
    throw Error("Distinct fictional credentials required");
  const settings=authConfig({VIDEOMEET_AUTH_ENABLED:"true",VIDEOMEET_AUTH_ORIGIN:config.origin,
    VIDEOMEET_AUTH_ACCOUNTS_JSON:JSON.stringify(identities.map(({username},i)=>({username,scrypt:hashes[i]})))});
  // Identity is stable only within this exact rehearsal and credential set.
  // Old browser cookies remain invalid after restart.
  const roster=identities.map(({username,id})=>{
    const scopedId=createHash("sha256").update(JSON.stringify(
      ["private-synthetic-identity-v1",config.origin,config.expiresAt,id,hashes])).digest("hex");
    settings.accounts.get(username).user.id=scopedId;
    return scopedId;
  });
  const auth=createAuthRouter(settings,{now,maxAttempts:5,sessionDeadline:config.expiresAt,dedicatedSyntheticCookie:true});
  const app=express().disable("x-powered-by");
  app.use((_req,res,next)=>{
    res.set({"Cache-Control":"no-store","Permissions-Policy":"microphone=(), camera=()","X-Robots-Tag":"noindex",
      "X-Content-Type-Options":"nosniff"});
    next();
  });
  app.use(reviewPrefix,express.json({limit:"512b",strict:true}),(req,res,next)=>{
    if(now()>=config.expiresAt||req.method!=="POST"||!["/login","/logout"].includes(req.path))return res.sendStatus(404);
    const body=req.body;
    const expected=req.path==="/login"?["username","password"]:[];
    if(!body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).length!==expected.length||
        !expected.every(key=>Object.hasOwn(body,key)))return res.sendStatus(400);
    return next();
  },auth);
  app.use((error,_req,res,_next)=>res.sendStatus(error?.status===413?413:error?.status===400?400:503));
  let closed=false;
  const sessions={handle:(req,res)=>closed?res.writeHead(404).end():app(req,res),
    close(){if(!closed){closed=true;auth.close();}}};
  try{
    return await createPrivateSyntheticHttp({env,now,sessions,requireHttpsIngress,roster,mongoClient,
      verifySession:req=>closed||now()>=config.expiresAt?null:auth.sessionUser(req)});
  }catch(error){sessions.close();throw error;}
}
