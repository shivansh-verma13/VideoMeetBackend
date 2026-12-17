import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import {once} from "node:events";
import {createLiveSpeechRouter} from "./live-speech-router.mjs";

test("private HTTP admission gates every live speech endpoint before request data is used",async t=>{
  assert.equal(createLiveSpeechRouter(),null);
  const actions=[];
  const app=express();
  app.use("/meeting-ai/live-speech",createLiveSpeechRouter({
    enabled:true,sameOrigin:req=>req.get("origin")==="https://stage.test",
    sessionUser:async req=>req.get("cookie")==="fixture=admitted"?{id:"admitted"}:
      req.get("cookie")==="fixture=uninvited"?{id:"uninvited"}:null,
    admit:async user=>user.id==="admitted",
    consentControl:async data=>{actions.push(data);return {roomId:"room",epoch:"epoch",granted:true,consented:true};},
    contract:{lease:async(...args)=>{actions.push(args);return {granted:true};},append:async(...args)=>{actions.push(args);return {accepted:true};}},
  }));
  const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const post=(action,body,cookie,origin="https://stage.test")=>fetch(
    "http://127.0.0.1:"+server.address().port+"/meeting-ai/live-speech/"+action,{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json",...(cookie&&{Cookie:cookie})},body:JSON.stringify(body),
  });
  assert.equal((await post("scope",{},null)).status,401);
  assert.equal((await post("scope",{},"fixture=admitted","https://other.test")).status,403);
  for(const name of ["scope","consent","lease","segments"])assert.equal((await post(name,{},"fixture=uninvited")).status,404);
  assert.equal((await post("consent",{accountId:"someone-else",roomId:"r",epoch:"e",granted:true},"fixture=admitted")).status,400);
  assert.equal(actions.length,0);
  const scope=await post("scope",{},"fixture=admitted");
  assert.equal(scope.headers.get("cache-control"),"no-store");
  assert.deepEqual(await scope.json(),{roomId:"room",epoch:"epoch",granted:true,consented:true});
  assert.deepEqual(actions[0],{accountId:"admitted"});
  assert.equal((await post("segments",{text:"x".repeat(5000)},"fixture=admitted")).status,413);
  assert.equal(actions.length,1);
});

const frontend=process.env.VIDEOMEET_REVIEW_LIVE_SPEECH_TRANSPORT;
test("paired frontend and server contracts reject capture until both staged users consent",{
  skip:!frontend,
},async t=>{
  const {pathToFileURL}=await import("node:url");
  const {createLiveSpeechTransport}=await import(pathToFileURL(frontend).href);
  const {createConsentLedger}=await import("./consent-ledger.mjs");
  const {createVerifiedCallConsent}=await import("./verified-call-consent.mjs");
  const {createLiveSpeechContract}=await import("./live-speech-contract.mjs");
  const origin="https://videomeet-ai-staging.onrender.com";
  const db=new Map();
  const ledger=createConsentLedger({
    async findOne({_id}){return structuredClone(db.get(_id)??null);},
    async insertOne(d){db.set(d._id,structuredClone(d));},
    async replaceOne({_id,version},d){
      if(db.get(_id)?.version!==version)return {modifiedCount:0};
      db.set(_id,structuredClone(d));
      return {modifiedCount:1};
    },
  });
  const bridge=createVerifiedCallConsent({ledger,allowLiveSpeech:true,findVerifiedScope:async accountIds=>({
    mode:"live",tenantId:"private-stage",callExpiresAt:Date.now()+30000,accountIds,
  })});
  const [caller,callee]=["host","guest"].map(userId=>({connected:true,data:{userId}}));
  const call={};
  await bridge.answered(call,caller,callee);
  const contract=createLiveSpeechContract({enabled:true,ledger,resolveCallScope:bridge.resolveLiveCallScope});
  const app=express();
  const cookies=new Map([["fictional=one","host"],["fictional=two","guest"]]);
  app.use("/meeting-ai/live-speech",createLiveSpeechRouter({
    enabled:true,sameOrigin:req=>req.get("origin")===origin,
    sessionUser:async req=>({id:cookies.get(req.get("cookie"))}),
    admit:async user=>["host","guest"].includes(user.id),consentControl:bridge.liveSpeechControl,contract,
  }));
  const server=app.listen(0,"127.0.0.1"); await once(server,"listening");
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const client=cookie=>createLiveSpeechTransport({
    origin,config:{mode:"product",meetingAI:{deployment:"private-staging",liveSpeech:"consented-local-v1"}},
    fetcher:(path,init)=>fetch("http://127.0.0.1:"+server.address().port+path,{
      ...init,headers:{...init.headers,Origin:origin,Cookie:cookie},
    }),
  });
  const [host,guest]=[client("fictional=one"),client("fictional=two")];
  const {roomId,epoch}=await host.scope();
  const scope={roomId,epoch};
  const chunk={...scope,streamId:"fake-local",ordinal:0,text:"Fictional check."};
  assert.equal(await host.publishText(chunk),false);
  assert.equal((await host.setConsent({...scope,granted:true})).consented,false);
  assert.equal(await host.readConsent(scope),null);
  assert.equal((await guest.setConsent({...scope,granted:true})).consented,true);
  assert.equal((await host.readConsent(scope)).allParticipants,true);
  assert.equal(await host.publishText(chunk),true);
  assert.equal((await guest.setConsent({...scope,granted:false})).consented,false);
  assert.equal(await host.publishText({...chunk,ordinal:1}),false);
  const principal={tenantId:"private-stage",accountId:"host"};
  assert.equal(await ledger.readRevision(principal,{...scope,revision:1}),null);
});
