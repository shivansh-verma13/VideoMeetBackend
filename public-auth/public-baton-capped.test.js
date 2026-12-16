import assert from "node:assert/strict";
import test from "node:test";
import {createProviderCappedPublicBaton} from "./public-baton.js";
import {createPublicCallPilot} from "./public-call-pilot.js";
import {configureNetlifyBatonPilot} from "./netlify-baton-runtime.js";
import {CALL_BROWSER_ORIGIN} from "./netlify-call-tickets.js";

const time=1_800_000_000_000;
const key="fictional-capped-test-only-signing-value";
const project="p_capped-fictional.1";
const settings={
  project,secret:key,approvedPublicNoCard:true,verifiedLiveStop:true,
  verifiedNoChargeHardCap:true,verifiedUntil:time+24*60*60_000,
};
test("capped mode does not invent remaining bytes and remains eligible beyond old window, but never past attested Free expiry",async()=>{
  let clock=time;
  const relay=createProviderCappedPublicBaton({...settings,now:()=>clock});
  assert.deepEqual(await relay.readUsage(),{hardCapVerified:true,providerManagedQuota:true});
  clock+=4*60*60_000;
  assert.equal(relay.isAvailable(),true);
  assert.equal((await relay.issue({ttlMs:600_000})).expiresAt,clock+600_000);
  clock=settings.verifiedUntil-330_000;
  assert.equal((await relay.issue({ttlMs:600_000})).expiresAt,settings.verifiedUntil);
  clock=settings.verifiedUntil;
  assert.equal(relay.isAvailable(),false);
  await assert.rejects(relay.issue({ttlMs:600_000}));
});
test("unverified mode cannot start and cannot be activated by a vendor error object",async()=>{
  for (const overrides of [{verifiedNoChargeHardCap:false},{approvedPublicNoCard:false},
    {verifiedLiveStop:false},{verifiedUntil:time-1},{verifiedUntil:time+32*24*60*60_000}]) {
    assert.throws(()=>createProviderCappedPublicBaton({...settings,...overrides,now:()=>time}));
  }
  const relay=createProviderCappedPublicBaton({...settings,now:()=>time});
  const ledger={reserve:async()=>assert.fail("default adapter policy must not reserve without verified byte balance")};
  const defaultPolicy=createPublicCallPilot({provider:relay,ledger,now:()=>time});
  assert.equal((await defaultPolicy.checkout({id:"fixture"},{consented:true})).code,"relay_unavailable");
});
test("default still requires dashboard observation; explicit safe mode still requires canonical signed public ingress",async()=>{
  const options={
    config:{auth:{secure:true,mongoMode:"public"},netlifyProxy:{origin:CALL_BROWSER_ORIGIN}},
    authStore:{
      session:async()=>null,openPublicRelayLedger:async()=>({reserve:async()=>true}),
      openPublicSocketTicketStore:async()=>({replace:async()=>{},take:async()=>null}),
    },
    now:()=>time,
  };
  const env={
    VIDEOMEET_PUBLIC_CALL_PILOT:"true",VIDEOMEET_PUBLIC_RELAY_FREE_ISOLATED:"true",
    VIDEOMEET_PUBLIC_RELAY_PROVIDER:"baton",VIDEOMEET_PUBLIC_RELAY_BATON_PROJECT:project,
    VIDEOMEET_PUBLIC_RELAY_BATON_SECRET:key,VIDEOMEET_PUBLIC_RELAY_BATON_APPROVED_PUBLIC_NOCARD:"true",
    VIDEOMEET_PUBLIC_RELAY_ACTIVE_CUTOFF_VERIFIED:"true",
    VIDEOMEET_PUBLIC_RELAY_BATON_NO_CHARGE_HARD_CAP_VERIFIED:"true",
    VIDEOMEET_PUBLIC_RELAY_BATON_VERIFIED_UNTIL:new Date(settings.verifiedUntil).toISOString(),
  };
  await assert.rejects(configureNetlifyBatonPilot({...options,env}));
  const cap={...env,VIDEOMEET_PUBLIC_RELAY_BATON_MODE:"provider-capped"};
  await assert.rejects(configureNetlifyBatonPilot({...options,env:{...cap,VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT:"{}"}}));
  const runtime=await configureNetlifyBatonPilot({...options,env:cap});
  assert.equal(runtime.isAvailable(),true);
  await assert.rejects(configureNetlifyBatonPilot({
    ...options,config:{...options.config,netlifyProxy:{origin:"https://other.invalid"}},env:cap,
  }));
});
