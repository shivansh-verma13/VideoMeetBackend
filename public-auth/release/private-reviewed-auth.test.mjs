import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes,scryptSync} from "node:crypto";
import {once} from "node:events";
import express from "express";
import {openPrivateReviewedAuth} from "./private-reviewed-auth.mjs";
const origin="https://videomeet-ai-staging.onrender.com";
function setup() {
  const fixture=()=>{const password=randomBytes(24).toString("hex"),salt=randomBytes(16);
    return {password,verifier:salt.toString("hex")+":"+scryptSync(password,salt,64).toString("hex")};};
  const host=fixture(),guest=fixture();
  return {host,guest,env:{VIDEOMEET_AI_PRIVATE_STAGING:"true",VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN:origin,
    VIDEOMEET_AI_PRIVATE_HOST_SCRYPT:host.verifier,VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT:guest.verifier,
    RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_URL:origin,RENDER_EXTERNAL_HOSTNAME:new URL(origin).hostname}};
}
test("startup refuses identity drift, conflicting public settings and repeated credentials",()=>{
  const {env}=setup();
  assert.throws(()=>openPrivateReviewedAuth({env:{...env,RENDER_SERVICE_ID:"other"}}));
  assert.throws(()=>openPrivateReviewedAuth({env:{...env,VIDEOMEET_PUBLIC_SIGNUP:"true"}}));
  assert.throws(()=>openPrivateReviewedAuth({env:{...env,VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT:env.VIDEOMEET_AI_PRIVATE_HOST_SCRYPT}}));
});
test("real staging auth keeps two secure fictional sessions and denies all registration routes",async t=>{
  const {env,host,guest}=setup(),auth=openPrivateReviewedAuth({env});
  const app=express();auth.mount(app);
  app.get("/who",async (req,res)=>res.json(await auth.sessionUser(req)));
  const server=app.listen(0,"127.0.0.1");await once(server,"listening");
  t.after(async()=>{await new Promise(done=>server.close(done));auth.close();});
  const base="http://127.0.0.1:"+server.address().port;
  function post(path,body,settings={}) {
    return fetch(base+path,{method:"POST",
      headers:{Origin:origin,"Content-Type":"application/json",...settings},body:JSON.stringify(body)});
  }
  const cookies=[];
  for(const [role,input] of [["host",host],["guest",guest]]) {
    const username="fictional-ai-"+role;
    const denied=await post("/auth/login",{username,password:input.password},{Origin:"https://wrong.invalid"});
    assert.equal(denied.status,403);
    const response=await post("/auth/login",{username,password:input.password});
    assert.equal(response.status,200);
    const cookie=response.headers.get("set-cookie");
    assert.match(cookie,/^__Host-videomeet_session=/);
    assert.match(cookie,/; Secure/i);
    assert.match(cookie,/; HttpOnly/i);
    assert.match(cookie,/; SameSite=Strict/i);
    const token=cookie.split(";")[0];
    cookies.push(token);
    const user=await (await fetch(base+"/who",{headers:{Cookie:token}})).json();
    assert.equal(user.username,username);
    assert.equal(user.id,role==="host"?"fictional-vm-review-owner":"fictional-vm-review-guest");
  }
  assert.notEqual(...cookies);
  for(const path of ["signup","delete-account","recovery","change-password"])
    assert.equal((await post("/auth/"+path,{})).status,404);
  assert.equal((await post("/auth/logout",{},{Cookie:cookies[0]})).status,204);
  assert.deepEqual(await (await fetch(base+"/auth/session",{headers:{Cookie:cookies[0]}})).json(),{authenticated:false});
  assert.equal((await (await fetch(base+"/auth/session",{headers:{Cookie:cookies[1]}})).json()).authenticated,true);
});
