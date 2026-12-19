import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomBytes,scryptSync} from "node:crypto";
import {fileURLToPath} from "node:url";
const verifiedCommit="a".repeat(40);
const host="videomeet-ai-staging.onrender.com";
const origin="https://"+host;
const cfg=(overrides={})=>{
  const verifier=()=>{
    const salt=randomBytes(16);return salt.toString("hex")+":"+scryptSync(randomBytes(24),salt,64).toString("hex");
  };
  return {PATH:process.env.PATH,PORT:"0",RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",
    RENDER_EXTERNAL_URL:origin,RENDER_EXTERNAL_HOSTNAME:host,RENDER_GIT_COMMIT:verifiedCommit,
    VIDEOMEET_AI_PRIVATE_STAGING:"true",VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN:origin,
    VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC:"1",VIDEOMEET_REVIEWED_INGRESS_EXPECTED_COMMIT:verifiedCommit,
    VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:String(Date.now()+30_000),
    VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT:verifier(),VIDEOMEET_REVIEWED_INGRESS_TEST_GUEST_SCRYPT:verifier(),...overrides};
};
function start(env,{stopOnListen=false}={}){
  return new Promise((resolve,reject)=>{
    const p=spawn(process.execPath,[fileURLToPath(new URL("./start-private-ai-review.js",import.meta.url))],{env});
    const timeout=setTimeout(()=>{p.kill();reject(Error("Diagnostic startup timed out"));},8000);
    let output="";
    p.stdout.on("data",chunk=>{
      output+=chunk;
      if(stopOnListen&&output.includes("Private read-only ingress diagnostic is listening."))p.kill("SIGTERM");
    });
    p.stderr.on("data",chunk=>{output+=chunk;});
    p.on("error",error=>{clearTimeout(timeout);reject(error);});
    p.on("close",code=>{clearTimeout(timeout);resolve({code,output});});
  });
}
test("Render launcher accepts independent temporary accounts without stale baseline verifiers",async()=>{
  const r=await start(cfg(),{stopOnListen:true});
  assert.equal(r.code,0);
  assert.match(r.output,/read-only ingress diagnostic is listening/);
});
test("Render launcher fails closed with a fixed private reason and no secret values",async()=>{
  for(const [overrides,reason] of [
    [{RENDER_GIT_COMMIT:"b".repeat(40)},"VM_INGRESS_TARGET"],
    [{VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:"0"},"VM_INGRESS_WINDOW"],
    [{VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT:"fixture-marker-not-a-value"},"VM_INGRESS_AUTH"],
    [{VIDEOMEET_REVIEWED_INGRESS_TEST_HOST_SCRYPT:""},"VM_INGRESS_FIXTURE"],
  ]){
    const env=cfg(overrides);
    const r=await start(env);
    assert.equal(r.code,1);
    assert(r.output.includes("diagnostic-fixture/"+reason),r.output);
    assert(!r.output.includes(env.VIDEOMEET_REVIEWED_INGRESS_TEST_GUEST_SCRYPT));
    assert(!r.output.includes("fixture-marker-not-a-value"));
    assert(!r.output.includes("diagnostic is listening"));
  }
});
