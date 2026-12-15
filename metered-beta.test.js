import assert from "node:assert/strict";
import test from "node:test";
import {createMeteredBeta} from "./metered-beta.js";
import {configureInviteBeta} from "./beta-runtime.js";

const options={app:"fictional",key:"fixture-only",confirmedFree:true};
test("disabled by default; invited mode refuses local or ambiguous settings", async()=>{
  assert.deepEqual(await configureInviteBeta({env:{}}),{});
  await assert.rejects(configureInviteBeta({env:{VIDEOMEET_INVITE_BETA:"true"},config:{}}), /HTTPS/);
  assert.throws(()=>createMeteredBeta({...options,confirmedFree:false}),/Verified free/);
});
test("requires verified free usage and emits temporary standard TURN with propagation wait", async()=>{
  const provider=createMeteredBeta({...options, now:()=>1000, fetchImpl:async(url,init)=>{
    assert.equal(url.hostname,"fictional.metered.live");
    assert.equal(init.redirect,"error");
    if(url.pathname.endsWith("/current_usage")) {
      return Response.json({quotaInGB:.5,usageInGB:.25,overageInGB:0});
    }
    assert.equal(JSON.parse(init.body).expiryInSeconds,1800);
    return Response.json({username:"fixture",password:"fixture",expiryInSeconds:1800,apiKey:"omit-me"});
  }});
  assert.deepEqual(await provider.readUsage(),{hardCapVerified:true,availableBytes:250_000_000});
  const lease=await provider.issue({ttlMs:1800_000});
  assert.equal(lease.readyAt,121000);
  assert.ok(lease.iceServers[0].urls.every(url=>url.includes("standard.relay.metered.ca")));
  assert.ok(!JSON.stringify(lease).includes("omit-me"));
});
test("provider denial, overage, and non-free quota fail closed", async()=>{
  for(const data of [{quotaInGB:.5,usageInGB:.55,overageInGB:.05},{quotaInGB:20,usageInGB:0,overageInGB:0},{}]) {
    const p=createMeteredBeta({...options,fetchImpl:async()=>Response.json(data)});
    await assert.rejects(p.readUsage(),/quota could not be confirmed/);
  }
  const bad=createMeteredBeta({...options,fetchImpl:async()=>{throw Error("fixture-only");}});
  await assert.rejects(bad.readUsage(),{message:"Metered beta relay request failed"});
});
