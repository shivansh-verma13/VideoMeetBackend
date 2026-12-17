import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {request} from "node:http";
import {createHash,createHmac,randomBytes,randomUUID,scryptSync} from "node:crypto";
import {openPrivateNotesSender} from "./start-private-notes-sender.mjs";
import {hostedFictionalNotesConfig} from "./hosted-fictional-notes-transport.mjs";

const video="https://videomeet-ai-staging.onrender.com", notes="https://videomeet-notes-rehearsal.onrender.com";
const host=new URL(video).host, owner="fictional-vm-review-owner";
const prefix="/meeting-ai/speech/notes-review/";
const vmPass=randomBytes(24).toString("base64url");
const noteProof=randomBytes(32).toString("base64url");
const hash=value=>createHash("sha256").update(value).digest("hex");
const scrypt=()=>{
  const salt=randomBytes(16);
  return salt.toString("hex")+":"+scryptSync(vmPass,salt,64).toString("hex");
};
function env(time){return {
  RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_HOSTNAME:host,RENDER_EXTERNAL_URL:video,
  NOTES_REVIEW_SENDER_ENABLED:"true",NOTES_REVIEW_RECEIVER_SERVICE_ID:"srv-dchrjlgn74is73aqcofg",
  NOTES_REVIEW_RECEIVER_ORIGIN:notes,NOTES_REVIEW_EXPIRES_AT:String(time+180_000),
  NOTES_REVIEW_VM_HOST_SCRYPT:scrypt(),NOTES_REVIEW_VM_GUEST_SCRYPT:scrypt(),
  NOTES_REVIEW_PREPARE_KEY:randomBytes(32).toString("hex"),NOTES_REVIEW_READ_KEY:randomBytes(32).toString("hex"),
};}
const mac=(key,time,path)=>createHmac("sha256",key).update(JSON.stringify([time,"127.0.0.1","POST",path])).digest("hex");
function wireSign(key,time,path,raw,nonce=randomUUID()){
  const target=path+"?nonce="+nonce+"&digest="+hash(raw);
  return {target,headers:{"x-notes-client-ip":"127.0.0.1","x-notes-proxy-time":time,"x-notes-proxy-signature":mac(key,time,target)}};
}

test("launcher defaults off and refuses wrong service/origin, missing Notes ID, shared keys or external credentials",async()=>{
  const now=Date.now, config=env(now());
  assert.equal(await openPrivateNotesSender({}),null);
  for(const invalid of [{RENDER_SERVICE_ID:"srv-other"}, {RENDER_EXTERNAL_URL:undefined}, {NOTES_REVIEW_RECEIVER_SERVICE_ID:undefined},
    {NOTES_REVIEW_RECEIVER_SERVICE_ID:"srv-inexact-fixture"},{NOTES_REVIEW_RECEIVER_ORIGIN:"https://public.example"}, {NOTES_REVIEW_READ_KEY:config.NOTES_REVIEW_PREPARE_KEY},
    {NOTES_REVIEW_EXPIRES_AT:String(now()-10)}, {NOTES_REVIEW_EXPIRES_AT:String(now()+6*3600_000+1000)},
    {VIDEOMEET_AI_ATLAS_READONLY_URI:"do-not-use"}, {VIDEOMEET_PUBLIC_SIGNUP:"true"}]){
    assert.throws(()=>hostedFictionalNotesConfig({...config,...invalid},now),/Invalid isolated/);
  }
});
test("actual fictional sign-in, approved exact recap and opt-in gate the signed sender/read; revoke and expiry deny",async t=>{
  const time=Date.now();let clock=time;const now=()=>clock, config=env(time);
  let calls=0, acceptDestination=true, latest;
  const receiver=async(url,init)=>{
    calls++;
    const target=new URL(url);
    assert.equal(target.origin,notes);
    assert.equal(target.pathname,"/internal/fictional-notes-v1/notes/prepare");
    assert.equal(init.method,"POST");
    assert.equal(init.redirect,"error");
    assert.equal(target.searchParams.get("digest"),hash(init.body));
    assert.equal(init.headers["x-notes-proxy-signature"],mac(config.NOTES_REVIEW_PREPARE_KEY,init.headers["x-notes-proxy-time"],target.pathname+target.search));
    assert.equal(init.headers["x-notes-client-ip"],"127.0.0.1");
    assert.equal(init.headers.cookie,undefined);
    latest=JSON.parse(init.body);
    assert.deepEqual(Object.keys(latest).sort(),["owner","proposalId","recap"]);
    assert.equal(latest.owner,owner);
    // Receiver contract substitute only, does not pretend to commit a Note.
    return Response.json({proof:noteProof,consentUrl:(acceptDestination?notes:"https://other.example")+"/export/meeting",
      expiresAt:time+60_000});
  };
  const service=await openPrivateNotesSender(config,{now,fetcher:receiver});
  service.server.listen(0,"127.0.0.1");
  t.after(()=>service.close());
  await once(service.server,"listening");

  const send=(target,{body,raw,headers={},method="POST"}={})=>new Promise((resolve,reject)=>{
    const req=request({method,path:target,hostname:"127.0.0.1",port:service.server.address().port,
      headers:{host,"content-type":"application/json",...headers}},res=>{
      const parts=[];res.on("data",x=>parts.push(x));res.on("end",()=>{
        const response=Buffer.concat(parts).toString("utf8");let payload;
        try{payload=JSON.parse(response);}catch{}
        resolve({status:res.statusCode,headers:res.headers,payload});
      });
    });
    req.on("error",reject);
    req.end(raw ?? (body===undefined ? undefined:JSON.stringify(body)));
  });
  const screen=await send("/notes-rehearsal",{method:"GET"});
  assert.equal(screen.status,200);
  assert.equal(screen.headers["cache-control"],"no-store");
  assert.equal(screen.headers["cross-origin-opener-policy"],"same-origin-allow-popups");
  assert.match(screen.headers["content-security-policy"],/frame-ancestors 'none'/);
  assert.equal((await send("/notes-rehearsal",{method:"GET",headers:{host:"wrong.example"}})).status,404);
  const standard={origin:video,"sec-fetch-site":"same-origin"};
  async function login(username){
    const response=await send("/auth/login",{headers:standard,body:{username,password:vmPass}});
    assert.equal(response.status,200);
    assert.match(response.headers["set-cookie"][0],/^__Host-videomeet_session=.*; HttpOnly; Secure; SameSite=Strict$/);
    return response.headers["set-cookie"][0].split(";")[0];
  }
  const cookie=await login("fictional-ai-host"),guest=await login("fictional-ai-guest");
  const browser=(path,body={},auth=cookie)=>send(prefix+path,{body,headers:{...standard,cookie:auth}});
  assert.equal((await send("/auth/signup",{headers:standard,body:{username:"real-user",password:vmPass}})).status,404);
  assert.equal((await send("/meeting-ai/speech/segments",{headers:{...standard,cookie},body:{}})).status,404);
  assert.equal((await browser("scope",{},guest)).status,404);
  const {recap}=(await browser("scope")).payload;
  assert.equal((await browser("preview",{...recap,revision:recap.revision+1})).status,404);
  const draft=(await browser("preview",recap)).payload;
  assert.match(draft.draft.body,/fictional project Orchard/);
  const approvalInput={...recap,digest:draft.digest,confirmation:"approve-this-recap"};
  assert.equal((await browser("approve",{...approvalInput,digest:"0".repeat(64)})).status,404);
  assert.equal((await browser("approve",approvalInput,guest)).status,401);
  const {proposalId}=(await browser("approve",approvalInput)).payload;
  assert.equal((await browser("prepare",{proposalId})).status,404);
  assert.equal(calls,0);

  const readPath="/internal/fictional-notes-v1/videomeet/read";
  const payload={owner,proposalId,recap},raw=JSON.stringify(payload);
  const read=(signed=wireSign(config.NOTES_REVIEW_READ_KEY,String(clock),readPath,raw),body=raw,headers={})=>
    send(signed.target,{raw:body,headers:{...signed.headers,...headers}});
  assert.equal((await read()).status,404);
  const opted=await browser("opt-in",{...recap,proposalId,confirmation:"allow-fictional-notes-export"});
  assert.equal(opted.payload.optedIn,true);
  acceptDestination=false;
  assert.equal((await browser("prepare",{proposalId})).status,404);
  acceptDestination=true;
  const prepared=await browser("prepare",{proposalId});
  assert.equal(prepared.status,200);
  assert.deepEqual(prepared.payload.preparation,{proof:noteProof,consentUrl:notes+"/export/meeting",expiresAt:time+60_000});
  assert.deepEqual(latest,payload);
  assert.equal(prepared.payload.saved,false);
  assert.equal(prepared.headers["cache-control"],"no-store");

  const wrong=wireSign(config.NOTES_REVIEW_PREPARE_KEY,String(clock),readPath,raw);
  assert.equal((await read(wrong)).status,403);
  const forged=wireSign(config.NOTES_REVIEW_READ_KEY,String(clock),readPath,raw);
  assert.equal((await read(forged,raw+" ")).status,403);
  assert.equal((await read(undefined,raw,{cookie})).status,403);
  const stale=wireSign(config.NOTES_REVIEW_READ_KEY,String(clock-4000),readPath,raw);
  assert.equal((await read(stale)).status,403);
  const signed=wireSign(config.NOTES_REVIEW_READ_KEY,String(clock),readPath,raw);
  const claims=await Promise.all([read(signed),read(signed)]);
  assert.deepEqual(claims.map(x=>x.status).sort(),[200,403]);
  const reflected=claims.find(x=>x.status===200).payload;
  assert.equal(reflected.userId,owner);
  assert.equal(reflected.status,"approved");
  assert.deepEqual(reflected.recap,recap);
  assert.match(reflected.body,/fictional project Orchard/);
  assert.ok(reflected.sources.length>0);
  assert.equal(reflected.segments,undefined);
  assert.equal((await browser("revoke",{proposalId})).payload.revoked,true);
  assert.equal((await read()).status,404);
  assert.equal((await browser("prepare",{proposalId})).status,404);
  clock=time+180_000;
  assert.equal((await send("/notes-rehearsal",{method:"GET"})).status,404);
  assert.equal((await browser("scope")).status,404);
  assert.equal((await read()).status,404);
});

// Optional paired-server test with the reviewed Notes launcher. The in-memory
// Mongo-shaped collections exercise only machine prepare/read, never Notes auth/save.
test("paired checked-out Notes launcher issues signed consent proof from real sender re-read",{
  skip:!process.env.VIDEOMEET_TEST_NOTES_REHEARSAL_ROOT,
},async t=>{
  const {resolve}=await import("node:path");
  const {pathToFileURL}=await import("node:url");
  const root=resolve(process.env.VIDEOMEET_TEST_NOTES_REHEARSAL_ROOT);
  const load=path=>import(pathToFileURL(resolve(root,path)).href);
  const [{createRehearsal},{rehearsalConfig}]=await Promise.all([
    load("staging/notes-review/server.mjs"),load("staging/notes-review/policy.mjs"),
  ]);
  const time=Date.now(),now=()=>time, config=env(time);
  const notesHost=new URL(notes).host;
  const candidates=new Map(),requests=[],qualifiedReads=[];
  const fixtureCollections={
    users:{createIndex:async()=>{},updateOne:()=>assert.fail("prepare must not save a note")},
    meeting_export_replays:{
      createIndex:async()=>{},
      async insertOne(row){
        if(candidates.has(row._id))throw Object.assign(Error("replay"),{code:11000});
        candidates.set(row._id,row);
      },
    },
    meeting_export_scopes:{
      createIndex:async()=>{},
      async updateOne({_id},update){
        candidates.set(_id,{recap:update.$setOnInsert.recap,expiresAt:update.$max.expiresAt});
      },
      async findOne({_id,expiresAt}) {
        const row=candidates.get(_id);
        return row?.expiresAt>expiresAt.$gt?row:null;
      },
    },
    meeting_export_requests:{createIndex:async()=>{},insertOne:async row=>{requests.push(row);}},
  };
  const db={databaseName:"videomeet_notes_rehearsal",collection:name=>{
    assert.ok(Object.hasOwn(fixtureCollections,name));return fixtureCollections[name];
  }};
  // Rewrites only in these local tests. Assert exact outbound host first,
  // then speak directly to a local listener while preserving machine headers.
  const rewrite=(server,url,init,expectedHost,extra={})=>new Promise((done,reject)=>{
    const parsed=new URL(url);
    assert.equal(parsed.origin,"https://"+expectedHost);
    assert.equal(init.redirect,"error");
    const req=request({hostname:"127.0.0.1",port:server.address().port,path:parsed.pathname+parsed.search,
      method:init.method,headers:{...init.headers,host:expectedHost,...extra}},res=>{
      const chunks=[];res.on("data",x=>chunks.push(x));res.on("end",()=>{
        done(new Response(chunks.length?Buffer.concat(chunks):null,{status:res.statusCode,headers:res.headers}));
      });
    });
    req.on("error",reject);req.end(init.body);
  });
  let notesServer,videoService;
  videoService=await openPrivateNotesSender(config,{now,fetcher:(url,init)=>
    rewrite(notesServer,url,init,notesHost,{"x-forwarded-proto":"https"})});
  videoService.server.listen(0,"127.0.0.1");
  t.after(()=>videoService.close());
  await once(videoService.server,"listening");
  // Parser-only fixture; no credential-bearing literal or database connection.
  const atlasHost="fixture.example.mongodb.net";
  const uri=new URL("mongodb+srv://"+atlasHost);
  uri.username=randomBytes(8).toString("hex");
  uri.password=randomBytes(24).toString("hex");
  uri.pathname="/videomeet_notes_rehearsal";
  const notesConfig=rehearsalConfig({NOTES_REVIEW_ENABLED:"true",RENDER_SERVICE_NAME:"videomeet-notes-rehearsal",
    RENDER_EXTERNAL_URL:notes,RENDER_SERVICE_ID:config.NOTES_REVIEW_RECEIVER_SERVICE_ID,
    NOTES_REVIEW_SERVICE_ID:config.NOTES_REVIEW_RECEIVER_SERVICE_ID,NOTES_REVIEW_EXPIRES_AT:config.NOTES_REVIEW_EXPIRES_AT,
    NOTES_REVIEW_ATLAS_HOST:atlasHost,NOTES_REVIEW_MONGO_URL:uri.href,
    NOTES_REVIEW_PREPARE_KEY:config.NOTES_REVIEW_PREPARE_KEY,NOTES_REVIEW_READ_KEY:config.NOTES_REVIEW_READ_KEY,
    NOTES_REVIEW_BROWSER_KEY:randomBytes(32).toString("hex"),JWT_SECRET:randomBytes(32).toString("hex"),COOKIE_SECRET:randomBytes(32).toString("hex")},now());
  const notesApp=await createRehearsal(notesConfig,db,{now,async fetcher(url,init){
    const response=await rewrite(videoService.server,url,init,host);
    qualifiedReads.push(response.status);
    return response;
  }});
  notesServer=notesApp.listen(0,"127.0.0.1");
  t.after(()=>new Promise(finish=>notesServer.close(finish)));
  await once(notesServer,"listening");

  const base={"content-type":"application/json",origin:video,"sec-fetch-site":"same-origin"};
  const send=(path,body,headers=base)=>rewrite(videoService.server,video+path,{method:"POST",redirect:"error",body:JSON.stringify(body),headers},host);
  const login=await send("/auth/login",{username:"fictional-ai-host",password:vmPass});
  assert.equal(login.status,200);
  const cookie=login.headers.get("set-cookie").split(";")[0];
  const post=(action,body={})=>send(prefix+action,body,{...base,cookie});
  const {recap}=await (await post("scope")).json();
  const {digest}=await (await post("preview",recap)).json();
  const {proposalId}=await (await post("approve",{...recap,digest,confirmation:"approve-this-recap"})).json();
  assert.equal((await post("prepare",{proposalId})).status,404);
  assert.equal(requests.length,0);
  assert.equal((await post("opt-in",{...recap,proposalId,confirmation:"allow-fictional-notes-export"})).status,200);
  const prepared=await(await post("prepare",{proposalId})).json();
  assert.equal(prepared.preparation.consentUrl,notes+"/export/meeting");
  assert.match(prepared.preparation.proof,/^[a-zA-Z0-9_-]{43}$/);
  assert.ok(prepared.preparation.expiresAt<=notesConfig.deadline);
  assert.equal(prepared.saved,false);
  assert.equal(requests.length,1);
  assert.equal(requests[0].state,"pending");
  assert.equal(requests[0].ownerId,undefined);
  assert.deepEqual(qualifiedReads,[200]);
  assert.equal((await post("revoke",{proposalId})).status,200);
  const target=wireSign(config.NOTES_REVIEW_PREPARE_KEY,String(time),"/internal/fictional-notes-v1/notes/prepare",
    JSON.stringify({owner,proposalId,recap}));
  assert.equal((await rewrite(notesServer,notes+target.target,{method:"POST",redirect:"error",
    headers:{"content-type":"application/json",...target.headers},body:JSON.stringify({owner,proposalId,recap})},
  notesHost,{"x-forwarded-proto":"https"})).status,404);
  assert.deepEqual(qualifiedReads,[200,404]);
  assert.equal(requests.length,1);
});
