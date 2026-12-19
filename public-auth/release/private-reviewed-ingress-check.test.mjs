import assert from "node:assert/strict";
import test from "node:test";
import {createPrivateReviewedIngressCheck} from "./private-reviewed-ingress-check.mjs";
const publicNames=["fictional-ai-host","fictional-ai-guest"].map((username,i)=>({id:"fixture"+i,username}));
const hostname="videomeet-ai-staging.onrender.com",origin="https://"+hostname,commit="a".repeat(40);
const baseline=1700000000000;
function setup(changes={},sessionUser=async()=>publicNames[0]){
  let time=baseline;
  const env={RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_URL:origin,
    RENDER_EXTERNAL_HOSTNAME:hostname,RENDER_GIT_COMMIT:commit,VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC:"1",
    VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:String(baseline+2000),...changes};
  const check=createPrivateReviewedIngressCheck({env,expectedCommit:commit,fictionalAccounts:publicNames,sessionUser,now:()=>time});
  const rawHeaders=["Host",hostname,"Origin",origin,"Sec-Fetch-Site","same-origin","Cf-Ray","1234abcdef1234ab-BOM","X-Forwarded-Proto","https"];
  async function call(changes={}){
    const out={};
    await check({method:"POST",body:{},rawHeaders,socket:{encrypted:false},...changes},
      {setHeader(name,value){out[name]=value;},status(x){out.status=x;return this;},json(data){out.data=data;}});
    return out;
  }
  return {check,call,rawHeaders,advance:()=>{time+=3000;}};
}
test("off unless explicitly enabled for exact staging deployment and cutoff",()=>{
  assert.equal(setup({VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC:"0"}).check,null);
  assert.throws(()=>setup({RENDER_SERVICE_ID:"unrelated"}));
  assert.throws(()=>setup({RENDER_GIT_COMMIT:"b".repeat(40)}));
  assert.throws(()=>setup({VIDEOMEET_PUBLIC_CALLS:"1"}));
  assert.throws(()=>setup({VIDEOMEET_REVIEWED_INGRESS_CHECK_EXPIRES_MS:String(baseline+610000)}));
});
test("reports only indicators, never native TLS equivalence or a write permit",async()=>{
  const {call,rawHeaders}=setup();
  assert.deepEqual(await call(),{"Cache-Control":"no-store",status:200,data:{
    nativeTls:false,edgeHttpsIndicator:true,cloudflareMarker:true,enableWrites:false}});
  const repeated=await call({rawHeaders:[...rawHeaders,"x-forwarded-proto","https"]});
  assert.equal(repeated.data.edgeHttpsIndicator,false);
  assert.equal(repeated.data.enableWrites,false);
});
test("wrong origin, extra input, non-fictional session and expiry deny silently",async()=>{
  const {call,advance,rawHeaders}=setup();
  assert.equal((await call({method:"GET"})).status,404);
  assert.equal((await call({body:{test:true}})).status,404);
  assert.equal((await call({rawHeaders:[...rawHeaders,"origin",origin]})).status,404);
  assert.equal((await setup({},async()=>({id:"other",username:publicNames[0].username})).call()).status,404);
  advance();
  assert.equal((await call()).status,404);
});
