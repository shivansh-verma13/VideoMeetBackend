import test from "node:test";
import assert from "node:assert/strict";
import {openPrivateReviewedBaton} from "./private-reviewed-baton.mjs";
import {createPrivateReviewedMediaWindow} from "./private-reviewed-media-window.mjs";
const host="videomeet-ai-staging.onrender.com",origin="https://"+host,service="srv-dch86dmc6qcc73bsbqd0",t0=1800000000000;
function fixture(){
  let time=t0;
  const project="p_fictionalStage.1",endsAt=t0+90000;
  const accounts=[{id:"a",username:"fictional-ai-host"},{id:"b",username:"fictional-ai-guest"}];
  const env={RENDER:"true",RENDER_SERVICE_ID:service,RENDER_EXTERNAL_URL:origin,RENDER_EXTERNAL_HOSTNAME:host,
    VIDEOMEET_PRIVATE_REVIEWED_RELAY:"1",VIDEOMEET_PRIVATE_REVIEWED_RELAY_PROJECT:project,
    VIDEOMEET_PRIVATE_REVIEWED_RELAY_SECRET:"fictional-test-material-only-not-an-account"};
  const approvedFreeUsage={serviceId:service,origin,project,plan:"FREE",hardStop:true,noPaymentMethod:true,
    limitBytes:100_000_000_000,usedBytes:11200,observedAt:t0-2000};
  return {env,accounts,endsAt,approvedFreeUsage,now:()=>time,expire:()=>{time=endsAt;}};
}
test("provider adapter is off by default and rejects paid exposure, stale evidence and wrong service",()=>{
  const f=fixture();
  assert.equal(openPrivateReviewedBaton({...f,env:{}}),null);
  assert.throws(()=>openPrivateReviewedBaton({...f,approvedFreeUsage:{...f.approvedFreeUsage,hardStop:false}}));
  assert.throws(()=>openPrivateReviewedBaton({...f,approvedFreeUsage:{...f.approvedFreeUsage,observedAt:t0-900001}}));
  assert.throws(()=>openPrivateReviewedBaton({...f,env:{...f.env,RENDER_SERVICE_ID:"wrong"}}));
});
test("private credentials have the exact hard cutoff and are repeatable for the same fixture across restart",async()=>{
  const f=fixture(),first=openPrivateReviewedBaton(f);
  assert.equal(await first.verifyPrivateRelay({project:first.project,expiresAt:f.endsAt}),true);
  const req={userId:"a",username:"fictional-ai-host",expiresAt:f.endsAt};
  const result=await first.issueRelay(req);
  assert.equal(result.status,200);
  assert.equal(result.expiresAt,f.endsAt);
  assert.equal(result.config.iceTransportPolicy,"relay");
  const second=openPrivateReviewedBaton({...f,accounts:[{...f.accounts[0],id:"c"},f.accounts[1]]});
  assert.deepEqual(await second.issueRelay({...req,userId:"c"}),result);
  assert.equal((await second.issueRelay(req)).status,503);
  f.expire();
  assert.equal((await first.issueRelay(req)).status,503);
});

test("a late arrival gets the same short media window on both devices and restart does not reset it",async()=>{
  let clock=t0;
  const f=fixture(), endsAt=t0+870_000, now=()=>clock;
  const rows=new Map();
  const collection={findOne:async ({_id})=>rows.get(_id),insertOne:async doc=>{
    if(rows.has(doc._id)) throw Object.assign(Error("already reserved"),{code:11000});
    rows.set(doc._id,doc);
  }};
  const base={...f,now,endsAt};
  const reopen=()=>openPrivateReviewedBaton({...base,reserveMediaWindow:createPrivateReviewedMediaWindow({collection,endsAt,now})});
  assert.throws(()=>openPrivateReviewedBaton(base));
  const relay=reopen();
  clock+=605_000; // More than ten minutes to sign in and get both devices ready.
  const req={userId:"a",username:"fictional-ai-host",expiresAt:endsAt};
  const opposite={userId:"b",username:"fictional-ai-guest",expiresAt:endsAt};
  assert.equal(await relay.verifyPrivateRelay({...req,project:relay.project}),true);
  const [first,guest]=await Promise.all([relay.issueRelay(req),relay.issueRelay(opposite)]);
  assert.equal(first.status,200);
  assert.equal(guest.status,200);
  assert.equal(first.expiresAt,guest.expiresAt);
  assert.ok(first.expiresAt-clock<=300_000);
  assert.equal(rows.size,1);
  assert.notEqual(first.config.iceServers[0].username,guest.config.iceServers[0].username);
  clock+=5000;
  const later=openPrivateReviewedBaton({...base,reserveMediaWindow:createPrivateReviewedMediaWindow({collection,endsAt,now})});
  assert.deepEqual(await later.issueRelay(req),first);
  clock=endsAt;
  assert.equal((await later.issueRelay(req)).status,503);
});

test("a completed media window does not reopen while the private room remains accessible",async()=>{
  let clock=t0;
  const f=fixture(),endsAt=t0+875_000,now=()=>clock;
  let row;
  const collection={findOne:async ()=>row,insertOne:async value=>{row=value;}};
  const open=()=>openPrivateReviewedBaton({...f,endsAt,now,reserveMediaWindow:createPrivateReviewedMediaWindow({collection,endsAt,now})});
  const req={userId:"a",username:"fictional-ai-host",expiresAt:t0+300_000};
  const first=await open().issueRelay(req);
  assert.equal(first.status,200);
  clock=t0+301_000;
  assert.equal((await open().issueRelay({...req,expiresAt:clock+300_000})).status,503);
});
