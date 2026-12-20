import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import {openPublicHistory} from "./public-history-routes.mjs";
import {openPublicPrep} from "./public-prep-route.mjs";

async function api(t,router){
  const app=express();
  app.use(router);
  const server=app.listen(0,"127.0.0.1");
  await new Promise(resolve=>server.once("listening",resolve));
  t.after(()=>server.close());
  return "http://127.0.0.1:"+server.address().port;
}

test("history lists authorized revisions and rechecks a withdrawal during ownership lookup",async t=>{
  const actor={id:"owner"};
  const refs=[{roomId:"older",epoch:"old",revision:1},{roomId:"other",epoch:"new",revision:1}];
  const row=ref=>({...ref,expiresAt:Date.now()+10000,segments:[{segmentId:"line",speakerId:"owner",text:"Reviewed line"}]});
  let revoked=false;
  const history={
    locateRecentReviewedMeetings:async(_actor,limit)=>{assert.equal(limit,6);return refs;},
    readFinalizedSpeech:async(_actor,ref)=>revoked&&ref===refs[0]?null:row(ref),
    readOwnerFinalizedSpeech:async(_actor,ref)=>{if(ref===refs[0])revoked=true;return row(ref);},
    revoke:async()=>true
  };
  const origin=await api(t,openPublicHistory(history,async()=>actor));
  const result=await fetch(origin+"/history").then(r=>r.json());
  assert.deepEqual(result.recaps.map(r=>r.roomId),["other"]);
  assert.deepEqual(result.recap,result.recaps[0]);
  assert.equal(result.recap.canExport,true);
});

test("prep rechecks exact evidence after the session lookup",async t=>{
  let revoked=false,lookups=0;
  const ledger={
    locateRecentReviewedMeetings:async()=>[{tenantId:"public-videomeet",roomId:"room",epoch:"epoch",revision:1}],
    readFinalizedSpeech:async()=>revoked?null:{segments:[{segmentId:"line",speakerId:"owner",text:"Inez owns the gallery QR sign."}]}
  };
  const origin=await api(t,openPublicPrep({enabled:true,tenantId:"public-videomeet",ledger,available:()=>true},{
    verifiedBrowser:()=>true,
    sessionUser:async()=>{if(++lookups===2)revoked=true;return {id:"owner"};}
  }));
  const response=await fetch(origin,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({question:"Who owns the gallery QR sign?"})});
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.status,"no_answer");
  assert.deepEqual(result.body,[]);
  assert.deepEqual(result.evidence,[]);
});
