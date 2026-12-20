import assert from "node:assert/strict";
import {createHash,createHmac} from "node:crypto";
import {once} from "node:events";
import test from "node:test";
import {createVideoMeetServer} from "./server.js";
import {CALL_BROWSER_ORIGIN} from "./netlify-call-tickets.js";

test("hosted rehearsal exposes AI only to the two authenticated test accounts",async t=>{
  const origin="https://render.example.test", secret="fictional-signing-secret", siteId="fixture-site";
  const tokens=["a","b","c"].map(x=>x.repeat(64));
  const ids=["first","second","outsider"];
  const sessions=new Map(tokens.map((token,i)=>[createHash("sha256").update(token).digest("hex"),{id:ids[i]}]));
  const authStore={session:async key=>sessions.get(key)??null,close:async()=>{}};
  const config={auth:{secure:true,origin,mongoMode:"public"},netlifyProxy:{origin:CALL_BROWSER_ORIGIN,
    signedSiteUrl:CALL_BROWSER_ORIGIN,upstreamHost:new URL(origin).host,siteId,secret}};
  const runtime=createVideoMeetServer(config,{authStore,netlifyCallPilot:{isAvailable:()=>true,
    ticketStore:{replace:async()=>{},take:async()=>null}},publicMeetingLive:{enabled:true,
    rehearsalIds:new Set(ids.slice(0,2)),history:{persistClosed:async()=>{},locateRecentReviewedMeetings:async()=>[],
      readFinalizedSpeech:async()=>null,revoke:async()=>false}}});
  runtime.server.listen(0,"127.0.0.1");await once(runtime.server,"listening");
  config.netlifyProxy.upstreamHost="127.0.0.1:"+runtime.server.address().port;
  t.after(()=>runtime.close());
  const part=x=>Buffer.from(JSON.stringify(x)).toString("base64url");
  const data=part({alg:"HS256"})+"."+part({iss:"netlify",netlify_id:siteId,deploy_context:"production",
    site_url:CALL_BROWSER_ORIGIN,exp:Math.floor(Date.now()/1000)+60});
  const signature=data+"."+createHmac("sha256",secret).update(data).digest("base64url");
  for(const index of [0,1,2,null]){
    const headers={Origin:CALL_BROWSER_ORIGIN,"Sec-Fetch-Site":"same-origin","X-NF-Sign":signature,
      ...(index!==null&&{Cookie:"__Host-videomeet_session="+tokens[index]})};
    const base="http://127.0.0.1:"+runtime.server.address().port+"/netlify";
    const config=await fetch(base+"/videomeet/config",{headers}).then(r=>r.json());
    assert.equal(config.callMode,"public-pilot");
    assert.equal(config.publicMeetingAI===true,index===0||index===1);
    const history=await fetch(base+"/meeting-ai/history",{headers});
    assert.equal(history.status,index===0||index===1?200:401);
  }
});
