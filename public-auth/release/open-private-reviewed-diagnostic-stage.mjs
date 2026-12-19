// One-shot, source-only staging diagnostic. No capture, assets, transcript,
// retrieval, websocket or Notes-write routes are mounted in this build.
import express from "express";
import {randomBytes} from "node:crypto";
import {createServer} from "node:http";
import {openPrivateReviewedAuth} from "./private-reviewed-auth.mjs";
import {createPrivateReviewedIngressCheck} from "./private-reviewed-ingress-check.mjs";

const host="videomeet-ai-staging.onrender.com";
const hostVerifier="VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT";
const guestVerifier="VIDEOMEET_REVIEWED_INGRESS_TEST_GUEST_SCRYPT";
const allowed=new Set([hostVerifier,guestVerifier,"VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS","VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC","VIDEOMEET_REVIEWED_INGRESS_EXPECTED_COMMIT"]);
const path="/__private-review/ingress";
function page(nonce){
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Private VideoMeet ingress check</title><h1>Private VideoMeet ingress check</h1>
<p>Use only your temporary fictional test account. No microphone or camera is used.</p>
<form id="login"><label>Username <select id="actor"><option>fictional-ai-host</option><option>fictional-ai-guest</option></select></label>
<label>Password <input id="password" type="password" autocomplete="off" required></label>
<button>Sign in</button></form><p id="status" role="status"></p>
<button id="check" type="button" disabled>Check this connection</button><pre id="result" aria-live="polite"></pre>
<script nonce="${nonce}">
const el = id => document.getElementById(id);
const call = (url, body) => fetch(url, {method:"POST", credentials:"same-origin", redirect:"error",
  headers:{"Content-Type":"application/json"}, body:JSON.stringify(body)});
el("login").addEventListener("submit", async event => {
  event.preventDefault(); el("check").disabled=true; el("result").textContent="";
  const password=el("password").value; el("password").value="";
  try {
    const response=await call("/auth/login",{username:el("actor").value,password});
    el("check").disabled=!response.ok;
    el("status").textContent=response.ok?"Signed in. You can check this connection.":"Could not sign in with that temporary account.";
  } catch { el("status").textContent="Sign-in unavailable."; }
});
el("check").addEventListener("click", async () => {
  try {
    const response=await call("/__private-review/ingress-check",{});
    if(!response.ok)throw Error();
    const {nativeTls,edgeHttpsIndicator,cloudflareMarker,enableWrites}=await response.json();
    if(![nativeTls,edgeHttpsIndicator,cloudflareMarker].every(x=>typeof x==="boolean") || enableWrites!==false)throw Error();
    el("result").textContent=JSON.stringify({nativeTls,edgeHttpsIndicator,cloudflareMarker,enableWrites},null,2);
  } catch { el("result").textContent="Check unavailable. No write routes are enabled."; }
});
</script></html>`;
}

export function openPrivateReviewedDiagnosticStage({env,expectedCommit,now=Date.now}={}){
  if(env?.VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC!=="1")return null;
  if((env.VIDEOMEET_REVIEWED_INGRESS_EXPECTED_COMMIT!==undefined && env.VIDEOMEET_REVIEWED_INGRESS_EXPECTED_COMMIT!==expectedCommit) ||
     !env[hostVerifier] || !env[guestVerifier] ||
     Object.keys(env).some(name=>name.startsWith("VIDEOMEET_REVIEWED_INGRESS_")&&!allowed.has(name)))
    throw Object.assign(Error("Missing or invalid temporary ingress test parameters"),{code:"VM_INGRESS_FIXTURE"});
  const stale=[env.VIDEOMEET_AI_PRIVATE_HOST_SCRYPT,env.VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT].filter(Boolean);
  if(stale.includes(env[hostVerifier]) || stale.includes(env[guestVerifier]))
    throw Object.assign(Error("Invalid temporary ingress test accounts"),{code:"VM_INGRESS_FIXTURE"});
  let auth;
  try { auth=openPrivateReviewedAuth({env:{...env,
    VIDEOMEET_AI_PRIVATE_HOST_SCRYPT:env[hostVerifier],
    VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT:env[guestVerifier]},now});
  } catch {throw Object.assign(Error("Invalid isolated reviewed accounts"),{code:"VM_INGRESS_AUTH"});}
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
    app.use((req,res,next)=>req.headers.host===host ? next() : res.status(404).json({available:false}));
    app.get(path,(_req,res)=>{
      const nonce=randomBytes(24).toString("base64");
      res.set("Content-Security-Policy",`default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`);
      return res.type("html").send(page(nonce));
    });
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
