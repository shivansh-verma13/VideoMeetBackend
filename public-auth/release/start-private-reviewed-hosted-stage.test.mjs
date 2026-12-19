import test from "node:test";
import assert from "node:assert/strict";
import {privateAiStartupMode} from "./start-private-ai-review.js";
import {readPrivateReviewedRelease,startPrivateReviewedHostedStage} from "./start-private-reviewed-hosted-stage.mjs";
test("existing command defaults to original app; distinct temporary modes are exclusive",async()=>{
  assert.equal(privateAiStartupMode({}),"baseline");
  assert.equal(privateAiStartupMode({VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC:"1"}),"diagnostic");
  assert.equal(privateAiStartupMode({VIDEOMEET_PRIVATE_REVIEWED_WEB:"1"}),"reviewed");
  assert.throws(()=>privateAiStartupMode({VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC:"1",VIDEOMEET_PRIVATE_REVIEWED_WEB:"1"}));
  assert.equal(await startPrivateReviewedHostedStage({}),null);
});
test("reviewed mode insists on exact receipt and isolated deployment before reading any hosted data",()=>{
  assert.throws(()=>readPrivateReviewedRelease({VIDEOMEET_PRIVATE_REVIEWED_WEB:"1",PORT:"65536"}),/port/);
  assert.throws(()=>readPrivateReviewedRelease({VIDEOMEET_PRIVATE_REVIEWED_WEB:"1"}),/authorized release record/);
  assert.throws(()=>readPrivateReviewedRelease({VIDEOMEET_PRIVATE_REVIEWED_WEB:"1",VIDEOMEET_PRIVATE_REVIEWED_EDGE_RECEIPT:"{}"}),/not admitted/);
});
