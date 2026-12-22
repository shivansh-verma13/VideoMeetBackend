import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import {fixture,A,B,OUT,ROOM,EPOCH} from "./recap-test-fixture.mjs";
import {openRecapRoutes} from "./recap-routes.mjs";

async function app(t,opts){
  const f=await fixture();
  const router=openRecapRoutes(f.recaps,req=>req.headers["x-user"]?{id:req.headers["x-user"]}:null,opts);
  const server=express().use("/meeting-ai",router).listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await new Promise(r=>server.once("listening",r));
  const origin="http://127.0.0.1:"+server.address().port+"/meeting-ai";
  const call=(path,{user,body,method=body?"POST":"GET",type="application/json",raw}={})=>fetch(origin+path,{method,headers:{...(user&&{"x-user":user}),...(body||raw?{"content-type":type}:{})},body:raw??(body&&JSON.stringify(body))});
  return {f,call};
}
const q=`?roomId=${ROOM}&epoch=${EPOCH}`;

test("GET /recap: 401 without session, 400 on bad query, 404 outsider, 200 participant with no-store",async t=>{
  const {call}=await app(t);
  assert.equal((await call("/recap"+q)).status,401);
  assert.equal((await call("/recap",{user:A})).status,400);
  assert.equal((await call("/recap?roomId=nope&epoch="+EPOCH,{user:A})).status,400);
  assert.equal((await call("/recap"+q+"&x=1",{user:A})).status,400);
  assert.equal((await call("/recap"+q,{user:OUT})).status,404);
  const res=await call("/recap"+q,{user:A});
  assert.equal(res.status,200);assert.equal(res.headers.get("cache-control"),"no-store");
  const body=await res.json();
  assert.equal(body.state,"draft");assert.equal(body.generator,"extractive-v1");assert.equal(body.roomId,ROOM);
  assert.ok(body.items.length&&body.sources.length);
});

test("edit then approve over HTTP, with 409 on stale versions and approval cleared by edits",async t=>{
  const {call}=await app(t);
  const v1=await (await call("/recap"+q,{user:A})).json();
  const edit=(v,over={})=>call("/recap-edit",{user:A,body:{roomId:ROOM,epoch:EPOCH,version:v.version,summary:v.summary,items:v.items.map(({id,text,selected})=>({id,text,selected})),...over}});
  const e=await edit(v1,{summary:"Reviewed by me"});
  assert.equal(e.status,200);const v2=await e.json();assert.equal(v2.version,2);
  assert.equal((await edit(v1)).status,409);
  assert.equal((await call("/recap-approve",{user:A,body:{roomId:ROOM,epoch:EPOCH,version:1}})).status,409);
  const ap=await call("/recap-approve",{user:A,body:{roomId:ROOM,epoch:EPOCH,version:2}});
  assert.equal(ap.status,200);const v3=await ap.json();assert.equal(v3.state,"approved");assert.ok(v3.approvedAt);
  const again=await (await edit(v3,{summary:"changed"})).json();
  assert.equal(again.state,"draft");assert.equal(again.approvedAt,undefined);
  const bGet=await (await call("/recap"+q,{user:B})).json();
  assert.equal(bGet.state,"draft");assert.notEqual(bGet.summary,"changed");
});

test("mutating routes: 401, 415, 400 on shape, 404 outsider, 413 oversize",async t=>{
  const {call}=await app(t);
  const ok={roomId:ROOM,epoch:EPOCH,version:1};
  assert.equal((await call("/recap-approve",{body:ok})).status,401);
  assert.equal((await call("/recap-approve",{user:A,raw:"x",type:"text/plain",method:"POST"})).status,415);
  assert.equal((await call("/recap-approve",{user:A,body:{...ok,extra:1}})).status,400);
  assert.equal((await call("/recap-approve",{user:A,body:{roomId:ROOM,epoch:EPOCH}})).status,400);
  assert.equal((await call("/recap-approve",{user:A,body:{...ok,version:"1"}})).status,400);
  assert.equal((await call("/recap-approve",{user:A,raw:"{bad",method:"POST"})).status,400);
  assert.equal((await call("/recap-approve",{user:A,raw:"[]",method:"POST"})).status,400);
  assert.equal((await call("/recap-edit",{user:A,body:{...ok,summary:"s",items:"no"}})).status,400);
  assert.equal((await call("/recap-edit",{user:A,body:{...ok,summary:"x".repeat(20000),items:[]}})).status,413);
  assert.equal((await call("/recap-approve",{user:OUT,body:ok})).status,404);
  assert.equal((await call("/recap-edit",{user:OUT,body:{...ok,summary:"s",items:[]}})).status,404);
});

test("invalid edit contents give 400 and approving with nothing selected gives 400",async t=>{
  const {call}=await app(t);
  const v=await (await call("/recap"+q,{user:A})).json();
  const body=over=>({roomId:ROOM,epoch:EPOCH,version:1,summary:v.summary,items:v.items.map(({id,text,selected})=>({id,text,selected})),...over});
  assert.equal((await call("/recap-edit",{user:A,body:body({items:[{id:"zz",text:"a",selected:true}]})})).status,400);
  const none=await call("/recap-edit",{user:A,body:body({items:v.items.map(i=>({id:i.id,text:i.text,selected:false}))})});
  assert.equal(none.status,200);
  assert.equal((await call("/recap-approve",{user:A,body:{roomId:ROOM,epoch:EPOCH,version:2}})).status,400);
});

test("revoking the lines makes recap routes 404 for both people",async t=>{
  const {f,call}=await app(t);
  await call("/recap"+q,{user:A});await call("/recap"+q,{user:B});
  assert.equal(await f.history.revoke(f.actor(B),f.scope),true);
  assert.equal((await call("/recap"+q,{user:A})).status,404);
  assert.equal((await call("/recap"+q,{user:B})).status,404);
  assert.equal(await f.draftCol.countDocuments({}),0);
});

test("optional sameOrigin hook yields 403 and a throwing session lookup yields 503",async t=>{
  const {call}=await app(t,{sameOrigin:req=>req.headers["x-same"]==="1"});
  assert.equal((await call("/recap"+q,{user:A})).status,403);
  const f=await fixture();
  const bad=openRecapRoutes(f.recaps,()=>{throw Error("db")});
  const server=express().use(bad).listen(0,"127.0.0.1");t.after(()=>server.close());
  await new Promise(r=>server.once("listening",r));
  assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/recap${q}`)).status,503);
  assert.equal(openRecapRoutes(null,()=>null),null);
});

test("GET /recaps lists only the caller's kept meetings, creates no drafts and gives follow-ups only after their own approval",async t=>{
  const {f,call}=await app(t);
  assert.equal((await call("/recaps")).status,401);
  assert.equal((await call("/recaps?accountId="+B,{user:A})).status,400);
  assert.deepEqual(await (await call("/recaps",{user:OUT})).json(),{meetings:[]});
  const res=await call("/recaps",{user:A});
  assert.equal(res.headers.get("cache-control"),"no-store");
  const [first]=(await res.json()).meetings;
  assert.deepEqual([first.roomId,first.epoch,first.lineCount,first.state,first.followUps],[ROOM,EPOCH,5,"draft",[]]);
  assert.equal(first.callAt,first.expiresAt-86400000);
  assert.equal(await f.draftCol.countDocuments({}),0);
  await call("/recap"+q,{user:A});
  await call("/recap-approve",{user:A,body:{roomId:ROOM,epoch:EPOCH,version:1}});
  const [mine]=(await (await call("/recaps",{user:A})).json()).meetings;
  assert.equal(mine.state,"approved");
  assert.deepEqual(mine.followUps.map(i=>i.text),["I'll send the signed copy by Friday."]);
  const [theirs]=(await (await call("/recaps",{user:B})).json()).meetings;
  assert.deepEqual([theirs.state,theirs.followUps],["draft",[]]);
  await f.history.revoke(f.actor(B),f.scope);
  assert.deepEqual(await (await call("/recaps",{user:A})).json(),{meetings:[]});
});
