import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes,scryptSync} from "node:crypto";
import {once} from "node:events";
import {request} from "node:http";
import {openPrivateReviewedDiagnosticStage} from "./open-private-reviewed-diagnostic-stage.mjs";
const hostname="videomeet-ai-staging.onrender.com",origin="https://"+hostname,commit="a".repeat(40);
const initial=1700000000000;
test("integrated stage diagnostic requires signed fixture session and has no write surface",async t=>{
  const creds=Array.from({length:2},()=>{
    const password=randomBytes(24).toString("hex"),salt=randomBytes(16);
    return {password,verifier:salt.toString("hex")+":"+scryptSync(password,salt,64).toString("hex")};
  });
  const env={RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_URL:origin,
    RENDER_EXTERNAL_HOSTNAME:hostname,RENDER_GIT_COMMIT:commit,VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC:"1",
    VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:String(initial+1000),
    VIDEOMEET_AI_PRIVATE_STAGING:"true",VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN:origin,
    VIDEOMEET_AI_PRIVATE_HOST_SCRYPT:creds[0].verifier,VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT:creds[1].verifier};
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
  assert.equal((await post("/__private-review/ingress-check",{},{Cookie})).status,404);
  assert.equal((await fetch(base+"/healthz")).status,200);
});
