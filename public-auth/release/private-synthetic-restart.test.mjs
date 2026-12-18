import {test} from "node:test";
import assert from "node:assert/strict";
import {randomBytes,scryptSync} from "node:crypto";
import {request} from "node:http";
import {once} from "node:events";
import {startPrivateSyntheticReview} from "./start-private-synthetic-review.mjs";
import {pickPrivateSyntheticChildEnv} from "./isolate-private-synthetic-review.mjs";
import {PRIVATE_AI_ORIGIN as origin} from "../meeting-ai/private-staging-policy.js";

const password="fictional disposable rehearsal";
const verifier=()=>{const salt=randomBytes(16);return salt.toString("hex")+":"+scryptSync(password,salt,64).toString("hex");};
const stage=()=>({
  RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_SERVICE_NAME:"videomeet-ai-staging",
  RENDER_EXTERNAL_URL:origin,VIDEOMEET_PRIVATE_SYNTHETIC_REHEARSAL:"true",
  VIDEOMEET_PRIVATE_SYNTHETIC_EXPIRES_AT:String(Date.now()+120_000),
  VIDEOMEET_PRIVATE_SYNTHETIC_HOST_SCRYPT:verifier(),VIDEOMEET_PRIVATE_SYNTHETIC_GUEST_SCRYPT:verifier(),
});
test("private synthetic startup cannot bind on the wrong service or fall back to local storage",async()=>{
  const env=stage(),bind=()=>assert.fail("must not bind");
  await assert.rejects(startPrivateSyntheticReview({...env,RENDER_SERVICE_ID:"wrong"},{bind}),/Wrong private/);
  await assert.rejects(startPrivateSyntheticReview(env,{bind}));
  const selected=pickPrivateSyntheticChildEnv({...env,VIDEOMEET_PRIVATE_SYNTHETIC_MONGO_URI:"only dedicated credential",
    VIDEOMEET_AUTH_MONGO_URI:"must not be inherited",OTHER_SECRET:"must not be inherited"});
  assert.equal(selected.VIDEOMEET_PRIVATE_SYNTHETIC_MONGO_URI,"only dedicated credential");
  assert.equal(selected.VIDEOMEET_AUTH_MONGO_URI,undefined);
  assert.equal(selected.OTHER_SECRET,undefined);
});

const port=process.env.VIDEOMEET_MONGO_FIXTURE_PORT;
test("hosted rehearsal HTTP contract on local Mongo: restart preserves exact recap and opt-in; withdrawal wins",
  {skip:!port,timeout:20000},async t=>{
  assert.match(port,/^37[0-9]{3}$/);
  const {MongoClient}=await import("mongodb");
  const env=stage();
  const clock={time:Date.now()};
  const now=()=>clock.time;
  const setup=async()=>{
    const client=new MongoClient(`mongodb://127.0.0.1:${port}/?replicaSet=vmfixture&directConnection=true`,{
      serverSelectionTimeoutMS:4000,
    });
    let stack;
    t.after(async()=>{try{await stack?.close();}finally{await client.close();}});
    stack=await startPrivateSyntheticReview(env,{now,mongoClient:client,bind:async server=>{
      server.listen(0,"127.0.0.1");
      await once(server,"listening");
    }});
    const status=(action,cookie,body={},overrides={})=>new Promise((resolve,reject)=>{
      const data=JSON.stringify(body);
      const req=request({host:"127.0.0.1",port:stack.server.address().port,
        method:"POST",path:"/private-synthetic-review/"+action,headers:{Host:new URL(origin).host,
          Origin:origin,"Sec-Fetch-Site":"same-origin","X-Forwarded-Proto":"https",
          "Content-Type":"application/json","Content-Length":Buffer.byteLength(data),Connection:"close",
          ...(cookie&&{Cookie:cookie}),...overrides}},res=>{
        const chunks=[];
        res.on("data",part=>chunks.push(part));
        res.on("end",()=>{const raw=Buffer.concat(chunks).toString();let value;try{value=JSON.parse(raw);}catch{value=raw;}
          resolve({code:res.statusCode,value,headers:res.headers});});
      });
      req.on("error",reject);req.end(data);
    });
    const login=async role=>{
      const result=await status("login",null,{username:"fictional-ai-"+role,password});
      assert.equal(result.code,200);
      const setCookie=result.headers["set-cookie"][0];
      assert.match(setCookie,/^__Host-videomeet_synthetic_session=.*Secure; SameSite=Strict/);
      return setCookie.split(";")[0];
    };
    return {stack,status,login,client};
  };
  const first=await setup();
  const host=await first.login("host"),guest=await first.login("guest");
  const question={question:"Which day did the fictional demo move to?"};
  const reveal={action:"reveal-next-fixture-line"};
  const go=(action,cookie,body)=>first.status(action,cookie,body);
  assert.equal((await go("reveal",host,reveal)).code,409);
  assert.equal((await first.status("session",host,{},{"X-Forwarded-Proto":"http"})).code,404);
  assert.equal((await first.status("session",host,{},{"Origin":"https://example.invalid"})).code,403);
  for(const cookie of [host,guest])assert.equal((await go("consent",cookie,{granted:true})).code,200);
  assert.equal((await go("reveal",guest,reveal)).code,409);
  assert.equal((await go("reveal",host,reveal)).code,200);
  assert.equal((await go("during",guest,question)).value.status,"no_answer");
  assert.equal((await go("confirm-line",guest)).code,409);
  assert.equal((await go("confirm-line",host)).code,200);
  const answer=(await go("during",guest,question)).value;
  assert.equal(answer.body[0].text,"The fictional demo moved to Thursday.");
  for(const cookie of [host,guest])assert.equal((await go("retain",cookie)).code,200);
  assert.equal((await go("finish",host)).code,200);
  const recap=(await go("recap",host)).value;
  assert.deepEqual(recap.evidence[0].ref,answer.evidence[0].ref);
  const preview=(await go("notes-preview",host)).value;
  const approval=(await go("notes-approve",host,{confirmation:"approve-this-recap",digest:preview.digest})).value;
  const receipt={proposalId:approval.proposalId};
  const check=who=>go("notes-check",who,receipt);
  assert.equal((await check(host)).code,409);
  assert.equal((await go("notes-opt-in",host,{...receipt,confirmation:"allow-fictional-notes-export"})).value.optedIn,true);
  assert.equal((await check(host)).value.saved,false);
  await first.stack.close(); await first.client.close();

  const second=await setup();
  const run=(action,cookie,body)=>second.status(action,cookie,body);
  assert.equal((await run("recap",host)).code,401);
  const returnedHost=await second.login("host"),returnedGuest=await second.login("guest");
  assert.deepEqual((await run("recap",returnedHost)).value.evidence,recap.evidence);
  assert.deepEqual((await run("brief",returnedHost)).value.evidence,recap.evidence);
  assert.deepEqual((await run("after",returnedGuest,question)).value.evidence,answer.evidence);
  assert.deepEqual((await run("notes-check",returnedHost,receipt)).value,{eligible:true,saved:false});
  assert.equal((await run("notes-check",returnedGuest,receipt)).code,409);
  assert.equal((await run("withdraw",returnedGuest)).value.withdrawn,true);
  assert.equal((await run("recap",returnedHost)).code,409);
  assert.equal((await run("notes-check",returnedHost,receipt)).code,409);
  clock.time=Number(env.VIDEOMEET_PRIVATE_SYNTHETIC_EXPIRES_AT);
  assert.equal((await run("session",returnedHost)).code,404);
});
