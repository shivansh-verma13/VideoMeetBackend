import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createServer} from "node:net";
import {DatabaseSync} from "node:sqlite";
import {createVideoMeetServer,readVideoMeetConfig} from "./server.js";

test("actual VideoMeet account sessions and strict origin gate the local fictional lifecycle",async(t)=>{
 const tmp=await mkdtemp(join(tmpdir(),"meeting-ai-app-"));
 const reserve=createServer();
 reserve.listen(0,"127.0.0.1");await once(reserve,"listening");
 const port=reserve.address().port;await new Promise(resolve=>reserve.close(resolve));
 const origin="http://127.0.0.1:"+port;
 const config=readVideoMeetConfig({VIDEOMEET_AUTH_ENABLED:"true",VIDEOMEET_ALLOW_INSECURE_LOOPBACK:"true",
   VIDEOMEET_AUTH_ORIGIN:origin,VIDEOMEET_AUTH_DB_PATH:join(tmp,"fictional.sqlite")});
 let runtime;
 t.after(async()=>{await runtime?.close();await rm(tmp,{recursive:true,force:true});});
 const launch=async(options)=>{
   runtime=createVideoMeetServer(config,options);
   runtime.server.listen(port,"127.0.0.1");await once(runtime.server,"listening");
 };
 const request=(path,data,actor,from=origin)=>fetch(origin+path,{method:data===undefined?"GET":"POST",
  headers:{Connection:"close",...(from&&{Origin:from}),...(actor&&{Cookie:actor.cookie}),...(data!==undefined&&{"content-type":"application/json"})},
  body:data===undefined?undefined:JSON.stringify(data)});
 const add=async username=>{
  const r=await request("/auth/signup",{username,password:"fictional passphrase never used elsewhere"});
  assert.equal(r.status,201);
  return {cookie:r.headers.get("set-cookie").split(";")[0],id:(await r.json()).user.id};
 };
 await launch();
 assert.equal((await (await request("/auth/meeting-ai/status")).json()).enabled,false);
 assert.equal((await request("/auth/meeting-ai/before",{query:"venue"})).status,404);
 const host=await add("demo-host"),guest=await add("demo-guest"),other=await add("demo-stranger");
 await runtime.close();runtime=null;
 const seg=(meetingId,segmentId,text)=>({meetingId,segmentId,text});
 const fixture={ownerId:host.id,participants:[host.id,guest.id],
  prior:{ownerId:host.id,consent:"granted",dataset:"fictional",revision:2,segments:[seg("past","venue","The venue shortlist had two names.")]},
  current:{dataset:"fictional",revision:3,segments:[seg("today","budget","Action: verify funding before Friday."),seg("today","forecast","Fictional finance forecast is not yet revealed.")]}};
 assert.throws(()=>createVideoMeetServer({...config,auth:{...config.auth,secure:true}},{meetingAIFixture:fixture}),/local authenticated/);
 let vectorCalls=0;
 await launch({meetingAIFixture:fixture,meetingAIVector:{
  embedLocal:async()=>[1,...Array(383).fill(0)],
  search:async(_principal,{meetingIds})=>{
   vectorCalls++;
   assert.deepEqual(meetingIds,["today"]);
   const row=persisted().find(r=>r.meetingId==="today");
   return [{score:1,ref:{type:"meetingSegment",meetingId:"today",generation:row.generation,revision:row.revision,segmentId:"forecast"}}];
  },
 }});
 const transcript=new DatabaseSync(join(tmp,"fictional.sqlite.meeting-ai"),{readOnly:true});
 t.after(()=>transcript.close());
 const persisted=()=>transcript.prepare("SELECT body FROM fixture_transcripts").all().map(r=>JSON.parse(r.body));
 assert.equal(persisted().length,0);
 const ai=(action,data,actor,from)=>request("/auth/meeting-ai/"+action,data,actor,from);
 const getResult=async(...args)=>{
   const r=await ai(...args);assert.equal(r.status,200);return (await r.json()).result;
 };
 assert.deepEqual((await (await request("/videomeet/config")).json()).meetingAI,{enabled:true,mode:"fictional"});
 assert.equal((await ai("status")).status,401);
 assert.deepEqual(await (await ai("status",undefined,guest)).json(),{enabled:true,mode:"fictional",role:"guest"});
 assert.equal((await (await ai("status",undefined,other)).json()).enabled,false);
 assert.equal((await ai("before",{query:"venue"},other)).status,403);
 assert.equal((await ai("before",{query:"venue"},guest)).status,403);
 assert.equal((await ai("before",{query:"venue"},host,"https://elsewhere.invalid")).status,403);
 assert.deepEqual((await getResult("before",{query:"venue"},host))[0].source,{meetingId:"past",segmentId:"venue",revision:2});
 await getResult("consent",{decision:true},host);
 assert.equal((await ai("start",{},host)).status,409);
 assert.equal(persisted().find(row=>row.meetingId==="today"),undefined);
 assert.equal((await ai("answer",{query:"verify funding"},host)).status,409);
 await getResult("consent",{decision:true},guest);
 await getResult("start",{},host);
 assert.deepEqual(persisted().find(row=>row.meetingId==="today").participants,[host.id,guest.id]);
 assert.deepEqual(await getResult("during",{query:"confirm budget"},guest),[]);
 assert.equal(vectorCalls,0);
 assert.equal((await getResult("answer",{query:"finance forecast"},guest)).status,"no_answer");
 assert.equal(vectorCalls,1);
 assert.equal((await ai("advanceFixture",{transcript:"not allowed"},host)).status,400);
 await getResult("advanceFixture",{},host);
 assert.deepEqual((await getResult("during",{query:"confirm budget"},guest))[0].source,{meetingId:"today",segmentId:"budget",revision:3});
 assert.equal((await getResult("answer",{query:"finance forecast"},guest)).status,"no_answer");
 const answer=await getResult("answer",{query:"verify funding"},guest);
 assert.equal(answer.status,"cited_excerpts");
 assert.equal(answer.body[0].text,"Action: verify funding before Friday.");
 assert.equal(answer.evidence[0].ref.revision,3);
 assert.equal(answer.saved,false);
 assert.equal((await ai("answer",{query:"verify funding",meetingIds:["past"]},guest)).status,400);
 assert.equal((await ai("answer",{query:"verify funding"},other)).status,403);
 assert.equal((await getResult("answer",{query:"send verify funding"},guest)).reason,"action_requires_separate_approval");
 await getResult("end",{},host);
 const draft=await getResult("draft",{query:"confirm budget"},host);
 const proposalId=draft.proposal.proposalId;
 assert.equal(draft.saved,false);
 assert.equal((await ai("approve",{proposalId,approved:true},guest)).status,403);
 assert.equal((await getResult("approve",{proposalId,approved:true},host)).status,"approved_for_preview");
 const rejected=await getResult("draft",{query:"confirm budget"},host);
 const rejectedId=rejected.proposal.proposalId;
 assert.equal((await ai("reject",{proposalId:rejectedId},guest)).status,403);
 assert.equal((await getResult("reject",{proposalId:rejectedId},host)).status,"rejected");
 assert.equal((await ai("approve",{proposalId:rejectedId,approved:true},host)).status,409);
 const another=await getResult("draft",{query:"confirm budget"},host);
 await getResult("consent",{decision:false},guest);
 assert.equal((await ai("answer",{query:"verify funding"},host)).status,409);
 const revoked=persisted().find(row=>row.meetingId==="today");
 assert.equal(revoked.enabled,false);
 assert.deepEqual(revoked.segments,[]);
 assert.deepEqual(revoked.participants,[]);
 assert.equal((await ai("approve",{proposalId:another.proposal.proposalId,approved:true},host)).status,409);
 assert.equal((await ai("save",{},host)).status,404);
 assert.equal((await request("/auth/logout",{},host)).status,204);
 assert.equal((await ai("status",undefined,host)).status,401);
});
