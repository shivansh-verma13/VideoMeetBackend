import assert from "node:assert/strict";
import test from "node:test";
import {mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";
import {createHash,randomBytes,scryptSync} from "node:crypto";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {once} from "node:events";
import {request} from "node:http";
import {gzipSync,gunzipSync} from "node:zlib";
import {openPrivateReviewedHostedStage} from "./open-private-reviewed-hosted-stage.mjs";

async function fixture(t){
  const origin="https://videomeet-ai-staging.onrender.com",host=new URL(origin).host;
  const gitCommit="6".repeat(40),t0=1800000000000;
  let time=t0;
  const now=()=>time;
  const directory=await mkdtemp(join(tmpdir(),"vm-stage-seal-"));
  t.after(()=>rm(directory,{force:true,recursive:true}));
  const sha=bytes=>createHash("sha256").update(bytes).digest("hex");
  const files=[];
  for(const [route,file,type] of [
    ["/__private-react-review/index.html","index.html","text/html"],
    ["/__caption-review/vosk-loader.wasm","worker.wasm","application/wasm"],
    ["/__private-review/notices/THIRD-PARTY-NOTICES.txt","notices.txt","text/plain"],
  ]){
    const text=Buffer.from("fixture file "+file);await writeFile(join(directory,file),text);
    files.push({route,file,type,bytes:text.length,sha256:sha(text)});
  }
  const model=Buffer.from("fictional pinned model bytes ".repeat(512));
  const modelRoute="/caption-model-files/vosk-en-0.15/fixture";
  await writeFile(join(directory,"fixture"),model);
  files.push({route:modelRoute,file:"fixture",type:"application/octet-stream",bytes:model.length,sha256:sha(model)});
  const modelWire=join(directory,"wire");
  await mkdir(modelWire);
  await writeFile(join(modelWire,"fixture.gz"),gzipSync(model));
  const manifest=Buffer.from(JSON.stringify({scope:"private-reviewed-caption-stage",files}));
  const manifestPath=join(directory,"assets.json");
  await writeFile(manifestPath,manifest);
  const assetConfig={directory,manifestPath,manifestSha256:sha(manifest),modelWire};
  const makeUser=()=>{const password=randomBytes(24).toString("hex"),salt=randomBytes(16);
    return {password,hash:salt.toString("hex")+":"+scryptSync(password,salt,64).toString("hex")};};
  const user=makeUser();
  const env={RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_URL:origin,
    RENDER_EXTERNAL_HOSTNAME:host,RENDER_SERVICE_NAME:"videomeet-ai-staging",RENDER_GIT_COMMIT:gitCommit,
    VIDEOMEET_PRIVATE_REVIEWED_WEB:"1",VIDEOMEET_AI_REVIEWED_SIGNAL:"true",
    VIDEOMEET_AI_HOSTED_CAPTIONS:"true",VIDEOMEET_AI_HOSTED_CAPTIONS_EXPIRES_MS:String(time+90000),
    VIDEOMEET_AI_PRIVATE_STAGING:"true",VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN:origin,
    VIDEOMEET_AI_PRIVATE_HOST_SCRYPT:user.hash,VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT:makeUser().hash};
  const evidence={provider:"render",serviceId:env.RENDER_SERVICE_ID,origin,gitCommit,assetManifestSha256:assetConfig.manifestSha256,
    diagnosticCommit:"3".repeat(40),verifiedAt:time-20,endsAt:time+90000,freeInstance:true,noDirectIngress:true,httpsEdgeObserved:true};
  const seen={leases:0,writes:0};
  const project="p_fixtureReview.1";
  const relay={project,verifyPrivateRelay:async()=>true,
    issueRelay:async({expiresAt})=>{
      seen.leases++;
      return {status:200,readyAt:time,expiresAt,config:{iceTransportPolicy:"relay",iceServers:[{
        urls:["turn:global.turn.getbaton.io:3478?transport=udp","turn:global.turn.getbaton.io:3478?transport=tcp",
          "turns:global.turn.getbaton.io:443?transport=tcp"],
        username:String(expiresAt/1000)+":"+project+":"+"a".repeat(32),credential:"A".repeat(27)+"=",
      }]}};
    }
  };
  const collection={findOne:async()=>null,insertOne:async()=>{seen.writes++;},replaceOne:async()=>{seen.writes++;return {modifiedCount:0};}};
  const cfg={env,evidence,assetConfig,collection,relay,now};
  return {cfg,now,expire:()=>{time+=90000;},seen,host,origin,user,model,modelRoute};
}
test("joined hosted shell requires approved exact package and mounts only staged routes",async t=>{
  const f=await fixture(t),{cfg,seen,host,origin,user,model,modelRoute}=f;
  await assert.rejects(openPrivateReviewedHostedStage({...cfg,evidence:{...cfg.evidence,httpsEdgeObserved:false}}),/not admitted/);
  const runtime=await openPrivateReviewedHostedStage(cfg);
  runtime.server.listen(0,"127.0.0.1");await once(runtime.server,"listening");
  t.after(runtime.close);
  const root="http://127.0.0.1:"+runtime.server.address().port;
  // Isolated HTTP response contract. Fixture values below simulate the edge
  // input shape; they are not evidence of a network or Render deployment.
  function send(method,path,body,extra={}){
    return new Promise((done,fail)=>{
      const req=request(root+path,{method,headers:{Host:host,Origin:origin,"Sec-Fetch-Site":"same-origin",
        "X-Forwarded-Proto":"https","Cf-Ray":"1234abcdefab-BOM","Content-Type":"application/json",...extra}},res=>{
        const chunks=[];res.on("data",b=>chunks.push(b));res.on("end",()=>done({
          status:res.statusCode,headers:res.headers,cookie:res.headers["set-cookie"]?.[0],data:Buffer.concat(chunks)}));
      });
      req.on("error",fail);req.end(body===undefined?undefined:JSON.stringify(body));
    });
  }
  assert.equal((await send("GET","/screening/sign-in")).status,200);
  assert.equal((await send("GET","/__caption-review/vosk-loader.wasm")).status,404);
  assert.equal((await send("POST","/__private-review/socket-ticket",{})).status,404);
  const login=await send("POST","/auth/login",{username:"fictional-ai-host",password:user.password});
  assert.equal(login.status,200);
  const Cookie=login.cookie.split(";")[0];
  const gzipHeaders={"Accept-Encoding":"gzip"};
  assert.equal((await send("GET",modelRoute,undefined,gzipHeaders)).status,404);
  const zipped=await send("GET",modelRoute,undefined,{...gzipHeaders,Cookie});
  assert.equal(zipped.status,200);
  assert.equal(zipped.headers["content-encoding"],"gzip");
  assert.equal(zipped.headers["cache-control"],"no-store");
  assert.equal(zipped.headers["vary"],"Accept-Encoding");
  assert.deepEqual(gunzipSync(zipped.data),model);
  assert.ok(zipped.data.length<model.length);
  assert.equal((await send("GET",modelRoute+".gz",undefined,{...gzipHeaders,Cookie})).status,404);
  const plain=await send("GET",modelRoute,undefined,{"Accept-Encoding":"identity",Cookie});
  assert.equal(plain.status,200);
  assert.equal(plain.headers["content-encoding"],undefined);
  assert.deepEqual(plain.data,model);
  assert.equal((await send("GET","/__caption-review/vosk-loader.wasm",undefined,{Cookie})).status,200);
  assert.equal((await send("POST","/__private-review/socket-ticket",{},{Cookie})).status,404);
  const lease=await send("POST","/__private-review/relay-lease",{},{Cookie});
  assert.equal(lease.status,200);
  assert.equal(JSON.parse(lease.data).iceServers.length,1);
  assert.equal((await send("POST","/__private-review/socket-ticket",{},{Cookie})).status,200);
  for(const path of ["/auth/signup","/meeting-ai/speech/segments","/meeting-ai/speech/notes-review/prepare"])
    assert.equal((await send("POST",path,{},{Cookie})).status,404);
  const capa=await send("POST","/meeting-ai/speech/capability",{},{Cookie});
  assert.equal(capa.status,200);
  assert.equal(JSON.parse(capa.data).caption,null);
  assert.equal((await send("POST","/meeting-ai/speech/review-confirm",{
    callId:"fake",roomId:"room",epoch:"past",streamId:"track",ordinal:0,text:"Not a live call",confirmation:"speaker-review"
  },{Cookie})).status,404);
  assert.deepEqual(seen,{leases:1,writes:0});
  f.expire();
  assert.equal((await send("POST","/__private-review/socket-ticket",{},{Cookie})).status,404);
  assert.equal((await send("GET","/__caption-review/vosk-loader.wasm",undefined,{Cookie})).status,404);
  await runtime.close();

});
