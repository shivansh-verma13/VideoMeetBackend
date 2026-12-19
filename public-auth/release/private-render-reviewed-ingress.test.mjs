import assert from "node:assert/strict";
import test from "node:test";
import {createPrivateReviewedRenderIngress,isPrivateReviewedRenderIngress} from "./private-render-reviewed-ingress.mjs";
import {createHostedCaptionAdmission} from "../meeting-ai/hosted-caption-admission.mjs";
const host="videomeet-ai-staging.onrender.com",origin="https://"+host;
const start=1800000000000,gitCommit="a".repeat(40),assetManifestSha256="b".repeat(64);
const env=()=>({RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",
  RENDER_EXTERNAL_URL:origin,RENDER_EXTERNAL_HOSTNAME:host,RENDER_GIT_COMMIT:gitCommit,VIDEOMEET_PRIVATE_REVIEWED_WEB:"1",
  VIDEOMEET_AI_HOSTED_CAPTIONS:"true",VIDEOMEET_AI_HOSTED_CAPTIONS_EXPIRES_MS:String(start+1000)});
const evidence=()=>({provider:"render",serviceId:"srv-dch86dmc6qcc73bsbqd0",origin,gitCommit,
  assetManifestSha256,diagnosticCommit:"c".repeat(40),verifiedAt:start-10,endsAt:start+2000,
  freeInstance:true,noDirectIngress:true,httpsEdgeObserved:true});
const raw=["Host",host,"Origin",origin,"Sec-Fetch-Site","same-origin","X-Forwarded-Proto","https","Cf-Ray","123456aabbcc-BOM"];
const request={method:"POST",rawHeaders:raw,socket:{encrypted:false}};
test("startup requires out-of-band staged evidence pinned to exact build and expires",()=>{
  let time=start;
  const good={env:env(),evidence:evidence(),expectedAssetManifestSha256:assetManifestSha256,now:()=>time};
  assert.equal(createPrivateReviewedRenderIngress({...good,env:{}}),null);
  assert.throws(()=>createPrivateReviewedRenderIngress({...good,evidence:{...evidence(),noDirectIngress:false}}));
  assert.throws(()=>createPrivateReviewedRenderIngress({...good,evidence:{...evidence(),assetManifestSha256:"d".repeat(64)}}));
  assert.throws(()=>createPrivateReviewedRenderIngress({...good,env:{...env(),VIDEOMEET_PUBLIC_SIGNUP:"1"}}));
  const ingress=createPrivateReviewedRenderIngress(good);
  assert.equal(isPrivateReviewedRenderIngress(ingress),true);
  assert.equal(isPrivateReviewedRenderIngress({...ingress}),false);
  assert.equal(ingress.browserMutation(request),true);
  assert.equal(ingress.serverRead(request),false);
  const serverOnly={method:"POST",headers:{},rawHeaders:["Host",host,"X-Forwarded-Proto","https","Cf-Ray","123456aabbcc-BOM"]};
  assert.equal(ingress.serverRead(serverOnly),true);
  assert.equal(ingress.serverRead({...serverOnly,headers:{cookie:"browser"}}),false);
  assert.equal(ingress.browserMutation({...request,rawHeaders:[...raw,"x-forwarded-proto","https"]}),false);
  assert.equal(ingress.websocket({...request,method:"GET",rawHeaders:[...raw,"Upgrade","websocket"]}),true);
  time+=2000;
  assert.equal(ingress.browserMutation(request),false);
});
test("trusted edge alone never supplies fictional session authorization",()=>{
  const cfg=env(),now=()=>start;
  const ingress=createPrivateReviewedRenderIngress({env:cfg,evidence:evidence(),expectedAssetManifestSha256:assetManifestSha256,now});
  const host={id:"speaker",username:"fictional-ai-host"},guest={id:"peer",username:"fictional-ai-guest"};
  const run={env:cfg,now,fictionalAccounts:[host,guest],readTrustedCall:async()=>null};
  assert.throws(()=>createHostedCaptionAdmission({...run,hostedIngress:{browserMutation:()=>true}}));
  const policy=createHostedCaptionAdmission({...run,hostedIngress:ingress});
  assert.equal(policy.admit(request,null),false);
  assert.equal(policy.admit(request,{id:"other",username:host.username}),false);
  assert.equal(policy.admit(request,host),true);
});
