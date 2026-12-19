import test from "node:test";
import assert from "node:assert/strict";
import {openPrivateReviewedBaton} from "./private-reviewed-baton.mjs";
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
