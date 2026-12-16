import assert from "node:assert/strict";
import {once} from "node:events";
import {createServer} from "node:net";
import test from "node:test";
import {loadOptionalNetlifyBatonPilot} from "./netlify-baton-runtime.js";
import {CALL_BROWSER_ORIGIN} from "./netlify-call-tickets.js";
import {createVideoMeetServer} from "./server.js";

const clock=1_801_000_000_000;
const project="p_fixture-only.1";
const env={
  VIDEOMEET_PUBLIC_CALL_PILOT:"true",VIDEOMEET_PUBLIC_RELAY_FREE_ISOLATED:"true",
  VIDEOMEET_PUBLIC_RELAY_PROVIDER:"baton",VIDEOMEET_PUBLIC_RELAY_BATON_PROJECT:project,
  VIDEOMEET_PUBLIC_RELAY_BATON_SECRET:"fictional-call-bootstrap-fixture",
  VIDEOMEET_PUBLIC_RELAY_BATON_APPROVED_PUBLIC_NOCARD:"true",VIDEOMEET_PUBLIC_RELAY_ACTIVE_CUTOFF_VERIFIED:"true",
};
const observation=observedAt=>JSON.stringify({project,plan:"FREE",limitBytes:100_000_000_000,usedBytes:0,observedAt});
const expectedWarning="Public calling unavailable. Existing accounts remain available.";

test("expired/malformed/missing quota after restart blocks calls but not public account startup",async t=>{
  const reserve=createServer().listen(0,"127.0.0.1");
  await once(reserve,"listening");
  const port=reserve.address().port;
  await new Promise(resolve=>reserve.close(resolve));
  const host="127.0.0.1:"+port, origin="https://"+host;
  const config={
    auth:{origin,secure:true,mongoMode:"public",publicSignup:true},
    netlifyProxy:{origin:CALL_BROWSER_ORIGIN},
  };
  const authStore={
    session:async()=>null,close:async()=>{},deleteAccount:async()=>{},
    openPublicRelayLedger:async()=>assert.fail("Invalid observation must not open the relay ledger"),
    openPublicSocketTicketStore:async()=>assert.fail("Invalid observation must not create ticket storage"),
  };
  const warnings=[];
  const warn=message=>warnings.push(message);
  const now=()=>clock;
  const options={config,authStore,now};
  assert.equal(await loadOptionalNetlifyBatonPilot({...options,env:{}},warn),null);
  assert.deepEqual(warnings,[]);
  let netlifyCallPilot;
  for(const snapshot of [undefined,"{private-fixture-sentinel",observation(clock-16*60_000)]){
    netlifyCallPilot=await loadOptionalNetlifyBatonPilot({
      ...options,env:{...env,VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT:snapshot},
    },warn);
    assert.equal(netlifyCallPilot,null);
  }
  assert.deepEqual(warnings,[expectedWarning,expectedWarning,expectedWarning]);

  const runtime=createVideoMeetServer(config,{authStore,netlifyCallPilot});
  runtime.server.listen(port,"127.0.0.1");await once(runtime.server,"listening");
  t.after(()=>runtime.close());
  const base="http://"+host;
  assert.equal((await fetch(base+"/healthz")).status,200);
  const configResult=await (await fetch(base+"/videomeet/config")).json();
  assert.deepEqual(configResult,{mode:"product",callMode:"off",signupEnabled:true,accountDeletionEnabled:true});
  assert.equal((await fetch(base+"/auth/session")).status,200);
  const noTicket=await fetch(base+"/netlify/videomeet/socket-ticket",{method:"POST"});
  assert.equal(noTicket.status,404);
});

test("invalid ticket storage or provider exception also degrades to account-only and logs only constant text",async()=>{
  const options={
    config:{auth:{secure:true,mongoMode:"public"},netlifyProxy:{origin:CALL_BROWSER_ORIGIN}},
    env:{...env,VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT:observation(clock)},
    now:()=>clock,
  };
  const warning=[];
  const store={session:async()=>null,openPublicRelayLedger:async()=>({reserve:async()=>true})};
  for(const openPublicSocketTicketStore of [async()=>({}),async()=>{throw Error("fixture secret sentinel");}]){
    const runtime=await loadOptionalNetlifyBatonPilot({
      ...options,authStore:{...store,openPublicSocketTicketStore},
    },message=>warning.push(message));
    assert.equal(runtime,null);
  }
  assert.deepEqual(warning,[expectedWarning,expectedWarning]);
});
