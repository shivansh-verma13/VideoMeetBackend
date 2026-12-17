import test from "node:test";
import assert from "node:assert/strict";
import {randomBytes,scryptSync} from "node:crypto";
import { once } from "node:events";
import {request} from "node:http";
import {io as connect} from "socket.io-client";
import {createServer as secureServer,request as secureRequest} from "node:https";
import {execFileSync} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openPrivateAiReview,verifyPrivateAiReviewEnv} from "./start-private-ai-review.js";
import {PRIVATE_AI_ORIGIN,createHostedAiPermit} from "../meeting-ai/private-staging-policy.js";
import {createVideoMeetServer} from "../server.js";

const pw="fictional disposable integration password";
const hash=()=>{const salt=randomBytes(16);return salt.toString("hex")+":"+scryptSync(pw,salt,64).toString("hex");};
const stage=()=>({VIDEOMEET_AI_PRIVATE_STAGING:"true",VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN:PRIVATE_AI_ORIGIN,
 RENDER_EXTERNAL_URL:PRIVATE_AI_ORIGIN,VIDEOMEET_AI_PRIVATE_HOST_SCRYPT:hash(),VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT:hash()});
test("hosted AI uses a distinct exact host and rejects production, relay and public auth settings",()=>{
 const env=stage();
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN:"https://videomeet-portfolio-accounts.onrender.com"}));
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,RENDER_EXTERNAL_URL:"https://other.onrender.com"}));
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_PUBLIC_SIGNUP:"true"}));
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_NETLIFY_PROXY_SECRET:"fake"}));
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_AI_PRIVATE_HOST_SCRYPT:"plaintext"}));
 assert.throws(()=>createVideoMeetServer({}, {meetingAIHostedPermit:createHostedAiPermit(()=>"ready")}));
});

async function fixture(t,env,atlasAdapter,{tls=false}={}){
 const runtime=openPrivateAiReview(env,{uiDir:null,atlasAdapter});
 runtime.server.listen(0,"127.0.0.1");await once(runtime.server,"listening");
 t.after(()=>runtime.close());
 let port=runtime.server.address().port, ca;
 if(tls){
  // Exercise the expected HTTPS front door rather than relaxing cookie or
  // hostname checks. The temporary certificate is trusted only by this test.
  const dir=mkdtempSync(join(tmpdir(),"videomeet-tls-fixture-"));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const key=join(dir,"key.pem"),cert=join(dir,"cert.pem"),name=new URL(PRIVATE_AI_ORIGIN).hostname;
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN="+name,
    "-addext","subjectAltName=DNS:"+name,"-keyout",key,"-out",cert],{stdio:"ignore"});
  ca=readFileSync(cert);
  const proxy=secureServer({key:readFileSync(key),cert:ca},(req,res)=>{
   const upstream=request({host:"127.0.0.1",port:runtime.server.address().port,path:req.url,
     method:req.method,headers:req.headers},upstreamResponse=>{
    res.writeHead(upstreamResponse.statusCode,upstreamResponse.headers);
    upstreamResponse.pipe(res);
   });
   upstream.on("error",()=>{res.writeHead(502);res.end();});
   req.pipe(upstream);
  });
  proxy.listen(0,"127.0.0.1");await once(proxy,"listening");
  port=proxy.address().port;
  t.after(()=>new Promise(resolve=>proxy.close(resolve)));
 }
 const call=(path,{data,cookie,host=new URL(PRIVATE_AI_ORIGIN).host,origin=PRIVATE_AI_ORIGIN}={})=>new Promise((resolve,reject)=>{
  const payload=data===undefined?null:JSON.stringify(data);
  const r=(tls?secureRequest:request)({...(tls&&{ca,servername:new URL(PRIVATE_AI_ORIGIN).hostname}),host:"127.0.0.1",port,path,method:payload===null?"GET":"POST",headers:{
   Host:host,Origin:origin,Connection:"close",...(cookie&&{Cookie:cookie}),
   ...(payload!==null&&{"Content-Type":"application/json","Content-Length":Buffer.byteLength(payload)})
  }},response=>{
   const chunks=[];response.on("data",b=>chunks.push(b));response.on("end",()=>{
    const text=Buffer.concat(chunks).toString();
    let body;try{body=JSON.parse(text);}catch{body=text;}
    resolve({body,status:response.statusCode,headers:response.headers});
   });
  });
  r.on("error",reject);r.end(payload);
 });
 const login=async username=>{
  const r=await call("/auth/login",{data:{username,password:pw}});
  assert.equal(r.status,200);
  const setCookie=r.headers["set-cookie"][0];
  assert.match(setCookie,/^__Host-videomeet_session=[0-9a-f]+;/);
  assert.match(setCookie,/; Secure/);assert.match(setCookie,/; HttpOnly/);assert.match(setCookie,/; SameSite=Strict/);
  return setCookie.split(";")[0];
 };
 const socket=(cookie,origin=PRIVATE_AI_ORIGIN)=>{
  const client=connect("http://127.0.0.1:"+runtime.server.address().port,{
   transports:["websocket"],upgrade:false,forceNew:true,reconnection:false,autoConnect:false,timeout:1500,
   extraHeaders:{Host:new URL(PRIVATE_AI_ORIGIN).host,Origin:origin,...(cookie&&{Cookie:cookie})},
  });
  t.after(()=>client.disconnect());return client;
 };
 return {call,login,socket};
}

test("without a read-only Atlas credential the staging UI remains private and routes fail closed",async t=>{
 const {call,login}=await fixture(t,stage());
 const config=await call("/videomeet/config");
 assert.deepEqual(config.body.meetingAI,{enabled:true,mode:"fictional",deployment:"private-staging"});
 assert.equal(config.body.callMode,"off");
 assert.equal((await call("/videomeet/config",{host:"videomeet-portfolio-accounts.onrender.com"})).status,403);
 assert.equal((await call("/netlify/auth/meeting-ai/status")).status,404);
 assert.equal((await call("/auth/meeting-ai/status")).status,401);
 assert.equal((await call("/auth/signup",{data:{username:"random",password:pw}})).status,503);
 const cookie=await login("fictional-ai-host");
 const status=await call("/auth/meeting-ai/status",{cookie});
 assert.deepEqual(status.body,{enabled:false,mode:"fictional",role:"host",reason:"atlas_not_configured"});
 const blocked=await call("/auth/meeting-ai/answer",{cookie,data:{query:"What day did the team move the moon sail launch to?"}});
 assert.deepEqual(blocked.body,{error:"staging_evidence_unavailable"});
 assert.equal(blocked.status,503);
});
test("presence alone cannot clear readiness; no connection is attempted",async t=>{
 const {call,login}=await fixture(t,{...stage(),VIDEOMEET_AI_ATLAS_READONLY_URI:"fictional-not-a-uri"});
 const cookie=await login("fictional-ai-guest");
 assert.equal((await call("/auth/meeting-ai/status",{cookie})).body.reason,"atlas_unavailable");
});
test("explicit test adapter can verify signed-in fictional consent and citations, with no export",async t=>{
 let ready=true, candidateCalls=0;
 const {call,login}=await fixture(t,{...stage(),VIDEOMEET_AI_ATLAS_READONLY_URI:"fictional-test-adapter-only"},{
  isReady:()=>ready,embedLocal:async()=>[1,...Array(383).fill(0)],search:async(_p,{scope})=>{
   candidateCalls++;return [{score:1,ref:{type:"meetingSegment",...scope,segmentId:"sail"}}];
  },
 });
 const host=await login("fictional-ai-host"), guest=await login("fictional-ai-guest");
 const ai=(action,cookie,data)=>call("/auth/meeting-ai/"+action,{cookie,data});
 assert.deepEqual((await ai("status",host)).body,{enabled:true,mode:"fictional",role:"host"});
 assert.equal((await ai("start",host,{})).status,409);
 for(const cookie of [host,guest])assert.equal((await ai("consent",cookie,{decision:true})).status,200);
 assert.equal((await ai("start",host,{})).status,200);
 const unrevealed=await ai("answer",guest,{query:"What day did the team move the moon sail launch to?"});
 assert.equal(unrevealed.body.result.status,"no_answer");
 assert.equal((await ai("advanceFixture",host,{})).status,200);
 const cited=await ai("answer",guest,{query:"What day did the team move the moon sail launch to?"});
 assert.equal(cited.status,200);
 assert.equal(cited.body.result.body[0].text,"The fictional observatory deferred the moon sail launch until Thursday.");
 assert.equal((await ai("notes-export",host,{proposalId:"fixture",confirmation:"copy-fictional-follow-up"})).status,404);
 assert.equal(candidateCalls,2);
 ready=false;
 assert.equal((await ai("answer",guest,{query:"What day did the team move the moon sail launch to?"})).status,503);
});

test("private lexical fixture through HTTPS is explicitly selected, labeled, and cannot use Atlas",async t=>{
 const env={...stage(),VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE:"lexical-fixture"};
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE:"unknown"}));
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_AI_ATLAS_READONLY_URI:"not-used"}));
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_AI_ATLAS_FIXTURE_SHA256:"not-used"}));
 assert.throws(()=>openPrivateAiReview(env,{uiDir:null,atlasAdapter:{}}));
 const {call,login}=await fixture(t,env,undefined,{tls:true});
 const config=(await call("/videomeet/config")).body;
 assert.equal(config.meetingAI.evidenceMode,"lexical-fixture");
 assert.equal(config.callMode,"off");
 assert.equal(config.signupEnabled,false);
 const ai=(action,cookie,data)=>call("/auth/meeting-ai/"+action,{cookie,data});
 assert.equal((await ai("status")).status,401);
 const [host,guest]=await Promise.all([login("fictional-ai-host"),login("fictional-ai-guest")]);
 const status=await ai("status",host);
 assert.equal(status.body.evidenceMode,"lexical-fixture");
 assert.equal(status.headers["cache-control"],"no-store");
 const query="What day did the team move the moon sail launch to?";
 assert.equal((await ai("start",host,{})).status,409);
 const before=await ai("before",host,{query:"venue"});
 assert.equal(before.status,200);
 assert.equal(before.body.result[0].source.revision,2);
 for(const cookie of [host,guest])assert.equal((await ai("consent",cookie,{decision:true})).status,200);
 assert.equal((await ai("start",host,{})).status,200);
 assert.equal((await ai("answer",guest,{query})).body.result.status,"no_answer");
 assert.equal((await ai("advanceFixture",host,{})).status,200);
 const cited=await ai("answer",guest,{query});
 assert.equal(cited.status,200);
 assert.equal(cited.body.evidenceMode,"lexical-fixture");
 assert.equal(cited.body.result.evidence[0].ref.revision,4);
 assert.match(cited.body.result.body[0].text,/Thursday/);
 for(let i=0;i<2;i++)assert.equal((await ai("advanceFixture",host,{})).status,200);
 assert.equal((await ai("end",host,{})).status,200);
 const draft=await ai("draft",host,{query:"verify moon sail launch"});
 assert.equal(draft.body.result.status,"proposed");
 assert.equal(draft.body.result.saved,false);
 assert.equal(draft.body.result.proposal.sources[0].segmentId,"launch-check");
 const proposalId=draft.body.result.proposal.proposalId;
 assert.equal((await ai("approve",guest,{proposalId,approved:true})).status,403);
 const approved=await ai("approve",host,{proposalId,approved:true});
 assert.equal(approved.body.result.status,"approved_for_preview");
 assert.equal(approved.body.result.saved,false);
 assert.equal((await ai("notes-export",host,{proposalId:"fictional-fixture",confirmation:"copy-fictional-follow-up"})).status,404);
 assert.equal((await ai("consent",guest,{decision:false})).status,200);
 const withdrawn=await ai("answer",host,{query});
 assert.ok(withdrawn.status===409 || withdrawn.body.result.status==="no_answer");
});

test("private launcher mounts transcription only for its two signed-in staged call participants", {timeout:6000}, async t=>{
 const env={...stage(),VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE:"lexical-fixture",
  VIDEOMEET_AI_PRIVATE_LIVE_REVIEW_UNTIL:new Date(Date.now()+60_000).toISOString()};
 for(const when of [new Date(Date.now()+3600_000).toISOString(),"tomorrow"]){
  assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_AI_PRIVATE_LIVE_REVIEW_UNTIL:when}));
 }
 assert.throws(()=>verifyPrivateAiReviewEnv({...env,VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE:"atlas-fixture"}));
 const {call,login,socket}=await fixture(t,env,undefined,{tls:true});
 const config=(await call("/videomeet/config")).body;
 assert.equal(config.callMode,"private-ai-review");
 assert.equal(config.meetingAI.liveSpeech,"consented-local-v1");
 assert.equal(config.signupEnabled,false);
 const noRole=(action,data,cookie,origin)=>call("/meeting-ai/live-speech/"+action,{data,cookie,origin});
 assert.equal((await noRole("scope",{})).status,401);
 const [host,guest]=await Promise.all([login("fictional-ai-host"),login("fictional-ai-guest")]);
 assert.equal((await noRole("scope",{},host,"https://unrelated.test")).status,403);
 assert.equal((await noRole("scope",{},host)).status,404);
 const denied=socket(null);const error=once(denied,"connect_error");denied.connect();await error;
 const caller=socket(host),callee=socket(guest);
 const [callerReady,calleeReady]=[caller,callee].map(async c=>{const ready=Promise.race([once(c,"me"),once(c,"connect_error").then(([err])=>{throw err;})]);c.connect();return ready;});
 const [,[guestId]]=await Promise.all([callerReady,calleeReady]);
 const incoming=once(callee,"calluser");
 const callId="fixture-private-live";
 caller.emit("calluser",{callId,userToCall:guestId,signalData:{kind:"fictional-offer"}});
 await incoming;
 const accepted=once(caller,"callaccepted");
 callee.emit("answercall",{callId,signal:{kind:"fictional-answer"}});
 assert.equal((await accepted)[0].expiresAt,Date.parse(env.VIDEOMEET_AI_PRIVATE_LIVE_REVIEW_UNTIL));
 let scope;
 for(let i=0;i<10;i++){
  const r=await noRole("scope",{},host);
  if(r.status===200){scope=r.body;break;}
  await new Promise(r=>setTimeout(r,5));
 }
 assert.ok(scope,"verified scope did not appear");
 const {roomId,epoch}=scope, refs={roomId,epoch};
 const line={...refs,streamId:"fixture",ordinal:0,text:"A fictional rehearsal minute."};
 assert.equal((await noRole("segments",line,host)).status,404);
 assert.equal((await noRole("consent",{...refs,granted:true},host)).body.consented,false);
 assert.equal((await noRole("lease",refs,host)).status,404);
 assert.equal((await noRole("consent",{...refs,granted:true},guest)).body.consented,true);
 assert.equal((await noRole("lease",refs,host)).body.allParticipants,true);
 assert.equal((await noRole("segments",line,host)).body.accepted,true);
 assert.equal((await noRole("consent",{...refs,granted:false},guest)).body.consented,false);
 assert.equal((await noRole("segments",{...line,ordinal:1},host)).status,404);
 const ended=once(callee,"callended");caller.emit("endcall",{callId});await ended;
 assert.equal((await noRole("scope",{},host)).status,404);
});

test("an expired review setting restarts with signaling and live transcription off",async t=>{
 const env={...stage(),VIDEOMEET_AI_PRIVATE_EVIDENCE_MODE:"lexical-fixture",
  VIDEOMEET_AI_PRIVATE_LIVE_REVIEW_UNTIL:new Date(Date.now()-1000).toISOString()};
 const {call}=await fixture(t,env);
 const config=(await call("/videomeet/config")).body;
 assert.equal(config.callMode,"off");
 assert.equal(config.meetingAI.liveSpeech,undefined);
 assert.equal((await call("/meeting-ai/live-speech/scope",{data:{}})).status,404);
});
