// One-shot, source-only staging diagnostic. No capture, assets, transcript,
// retrieval, websocket or Notes-write routes are mounted in this build.
import express from "express";
import {createServer} from "node:http";
import {openPrivateReviewedAuth} from "./private-reviewed-auth.mjs";
import {createPrivateReviewedIngressCheck} from "./private-reviewed-ingress-check.mjs";

export function openPrivateReviewedDiagnosticStage({env,expectedCommit,now=Date.now}={}){
  if(env?.VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC!=="1")return null;
  const auth=openPrivateReviewedAuth({env,now});
  try {
    const check=createPrivateReviewedIngressCheck({env,expectedCommit,sessionUser:auth.sessionUser,
      fictionalAccounts:auth.accounts,now});
    const deadline=Number(env.VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS);
    const app=express(); app.disable("x-powered-by");
    app.use((_req,res,next)=>{
      res.set({"Cache-Control":"no-store","X-Content-Type-Options":"nosniff",
        "Content-Security-Policy":"default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
        "Permissions-Policy":"camera=(), microphone=()"});
      return next();
    });
    app.get("/healthz",(_req,res)=>res.json({ok:true}));
    app.use((_req,res,next)=>now()<deadline ? next() : res.status(404).json({available:false}));
    auth.mount(app);
    app.post("/__private-review/ingress-check",express.json({limit:"1kb",strict:true}),check);
    app.use((_req,res)=>res.status(404).json({available:false}));
    const server=createServer(app);
    let closed=false;
    const close=async()=>{
      if(closed)return;closed=true;
      if(server.listening)await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
      auth.close();
    };
    return {server,close};
  } catch(error){auth.close();throw error;}
}
