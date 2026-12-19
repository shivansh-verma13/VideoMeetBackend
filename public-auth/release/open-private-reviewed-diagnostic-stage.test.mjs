import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes,scryptSync} from "node:crypto";
import {once} from "node:events";
import {request} from "node:http";
import {runInNewContext} from "node:vm";
import {openPrivateReviewedDiagnosticStage} from "./open-private-reviewed-diagnostic-stage.mjs";
const hostname="videomeet-ai-staging.onrender.com",origin="https://"+hostname,commit="a".repeat(40);
const initial=1700000000000;
test("integrated stage diagnostic requires signed fixture session and has no write surface",async t=>{
  const creds=Array.from({length:4},()=>{
    const password=randomBytes(24).toString("hex"),salt=randomBytes(16);
    return {password,verifier:salt.toString("hex")+":"+scryptSync(password,salt,64).toString("hex")};
  });
  const env={RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_URL:origin,
    RENDER_EXTERNAL_HOSTNAME:hostname,RENDER_GIT_COMMIT:commit,VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC:"1",
    VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:String(initial+1000),
    VIDEOMEET_AI_PRIVATE_STAGING:"true",VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN:origin,
    VIDEOMEET_AI_PRIVATE_HOST_SCRYPT:creds[2].verifier,VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT:creds[3].verifier,
    VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT:creds[0].verifier,VIDEOMEET_REVIEWED_INGRESS_TEST_GUEST_SCRYPT:creds[1].verifier};
  const envSnapshot={...env};
  for(const override of [
    {VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT:undefined},
    {VIDEOMEET_REVIEWED_INGRESS_TEST_GUEST_SCRYPT:undefined},
    {VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT:undefined,VIDEOMEET_REVIEWED_INGRESS_TEST_GUEST_SCRYPT:undefined},
    {VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT:creds[2].verifier},
    {VIDEOMEET_REVIEWED_INGRESS_OPERATOR_HOST_SCRYPT:creds[2].verifier},
    {VIDEOMEET_REVIEWED_INGRESS_EXPECTED_COMMIT:"b".repeat(40)},
    {RENDER_EXTERNAL_HOSTNAME:"other.onrender.com"},
    {VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:String(initial)},
    {VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:String(initial+600001)},
  ]) assert.throws(()=>openPrivateReviewedDiagnosticStage({env:{...env,...override},expectedCommit:commit,now:()=>initial}),/Invalid|invalid/);
  let time=initial;
  const stage=openPrivateReviewedDiagnosticStage({env,expectedCommit:commit,now:()=>time});
  stage.server.listen(0,"127.0.0.1");
  await once(stage.server,"listening");
  t.after(stage.close);
  const base="http://127.0.0.1:"+stage.server.address().port;
  const post=(path,data,overrides={})=>new Promise((resolve,reject)=>{
    const req=request(base+path,{method:"POST",
      headers:{Host:hostname,Origin:origin,"Sec-Fetch-Site":"same-origin","Content-Type":"application/json",...overrides}},response=>{
      const chunks=[];
      response.on("data",value=>chunks.push(value));
      response.on("end",()=>resolve({status:response.statusCode,
        cookie:response.headers["set-cookie"]?.[0],json:()=>JSON.parse(Buffer.concat(chunks))}));
    });
    req.on("error",reject);req.end(JSON.stringify(data));
  });
  const get=(path,host=hostname)=>new Promise((resolve,reject)=>{
    const req=request(base+path,{headers:{Host:host}},response=>{
      const chunks=[];response.on("data",chunk=>chunks.push(chunk));
      response.on("end",()=>resolve({status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks).toString()}));
    });req.on("error",reject);req.end();
  });
  assert.deepEqual(env,envSnapshot);
  const html=await get("/__private-review/ingress");
  assert.equal(html.status,200);
  assert.equal(html.headers["cache-control"],"no-store");
  assert.match(html.body,/Check this connection/);
  assert.match(html.headers["content-security-policy"],/connect-src 'self'/);
  assert(html.headers["content-security-policy"].includes("nonce-"+html.body.match(/nonce="([^"]+)"/)[1]));
  for(const c of creds){assert(!html.body.includes(c.password));assert(!html.body.includes(c.verifier));}
  assert.equal((await get("/__private-review/ingress","bad.example")).status,404);
  for(const path of ["/auth/recovery-codes","/notes","/meeting-ai","/config"]) assert.equal((await get(path)).status,404);
  assert.equal((await post("/auth/login",{username:"fictional-ai-host",password:creds[2].password})).status,401);
  assert.equal((await post("/auth/login",{username:"fictional-ai-guest",password:creds[1].password})).status,200);
  // Exercise the actual inline click/submit code over the bound local routes.
  // A tiny cookie-jar/DOM double models a normal same-origin browser; no edge is inferred.
  const fields=Object.fromEntries(["login","check","actor","password","status","result"]
    .map(id=>[id,{handlers:{},addEventListener(event,cb){this.handlers[event]=cb;}}]));
  let browserCookie;
  runInNewContext(html.body.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1],{
    document:{getElementById:id=>fields[id]},
    fetch:async(path,options)=>{
      assert.equal(options.credentials,"same-origin");
      assert.equal(options.redirect,"error");
      assert.equal(options.method,"POST");
      assert(["/auth/login","/__private-review/ingress-check"].includes(path));
      const response=await post(path,JSON.parse(options.body),browserCookie?{Cookie:browserCookie}:{});
      if(response.cookie)browserCookie=response.cookie.split(";")[0];
      return {ok:response.status===200,json:response.json};
    },
  });
  fields.actor.value="fictional-ai-host";
  fields.password.value=creds[0].password;
  await fields.login.handlers.submit({preventDefault(){}});
  assert.equal(fields.password.value,"");
  assert.equal(fields.check.disabled,false);
  await fields.check.handlers.click();
  assert.deepEqual(JSON.parse(fields.result.textContent),{nativeTls:false,edgeHttpsIndicator:false,cloudflareMarker:false,enableWrites:false});
  const login=await post("/auth/login",{username:"fictional-ai-host",password:creds[0].password});
  assert.equal(login.status,200);
  const Cookie=login.cookie.split(";")[0];
  // Real HTTP socket, but intentionally no actual Render edge in this test.
  assert.equal((await post("/__private-review/ingress-check",{})).status,404);
  const observation=await post("/__private-review/ingress-check",{},{Cookie});
  assert.equal(observation.status,200);
  assert.deepEqual(await observation.json(),{nativeTls:false,edgeHttpsIndicator:false,cloudflareMarker:false,enableWrites:false});
  for(const path of ["/auth/signup","/meeting-ai/speech/review-confirm","/meeting-ai/speech/notes-review/prepare","/socket.io"])
    assert.equal((await post(path,{},{Cookie})).status,404);
  time+=1000;
  assert.equal((await get("/__private-review/ingress")).status,404);
  assert.equal((await post("/__private-review/ingress-check",{},{Cookie})).status,404);
  assert.equal((await fetch(base+"/healthz")).status,200);
});
