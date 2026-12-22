import assert from "node:assert/strict";
import test from "node:test";
import {createMemoryCollection} from "./memory-collection.mjs";
import {createRecapDrafts,extractItems,buildSummary,GENERATOR} from "./recap-drafts.mjs";
import {fixture,LINES,A,B,OUT,ROOM,EPOCH} from "./recap-test-fixture.mjs";

test("extractItems is deterministic, quotes sentences, classifies kinds and caps at 8",()=>{
  const a=extractItems(LINES),b=extractItems(LINES);
  assert.deepEqual(a,b);
  assert.deepEqual(a.map(i=>[i.id,i.kind,i.text,i.sourceSegmentIds[0]]),[
    ["i1","decision","We agreed on the blue theme last week.","s2"],
    ["i2","commitment","I'll send the signed copy by Friday.","s3"],
    ["i3","question","Can we move the review to next Tuesday?","s4"]]);
  const many=Array.from({length:20},(_,i)=>({segmentId:"m"+i,speakerId:A,text:`We will do task ${i}.`}));
  assert.equal(extractItems(many).length,8);
  assert.deepEqual(extractItems(many).map(i=>i.sourceSegmentIds[0]),many.slice(0,8).map(s=>s.segmentId));
});

test("extractItems falls back to the first three lines as highlights and never invents text",()=>{
  const plain=[1,2,3,4].map(i=>({segmentId:"p"+i,speakerId:A,text:`Plain statement number ${i}. Second part.`}));
  const items=extractItems(plain);
  assert.equal(items.length,3);
  assert.ok(items.every(i=>i.kind==="highlight"));
  assert.deepEqual(items.map(i=>i.text),["Plain statement number 1.","Plain statement number 2.","Plain statement number 3."]);
  for(const it of extractItems(LINES))assert.ok(LINES.some(l=>l.text.includes(it.text)),"quoted from a line");
});

test("long sentences are clipped at 200 characters",()=>{
  const text="We will "+"word ".repeat(80).trim()+".";
  const [it]=extractItems([{segmentId:"x",speakerId:A,text}]);
  assert.ok(it.text.length<=200);assert.ok(it.text.endsWith("\u2026"));
});

test("buildSummary states the count, prints no calendar date and says it is built from confirmed lines",()=>{
  assert.equal(buildSummary(1,Date.UTC(2026,11,22,23)),"1 confirmed line from your call. Built from lines you both confirmed. Check it before approving.");
  assert.match(buildSummary(5,0),/^5 confirmed lines from your call\./);
  assert.doesNotMatch(buildSummary(5,0),/\d{4}-\d{2}-\d{2}/);
});

test("get lazily creates a private draft view with sources labelled per viewer",async()=>{
  const f=await fixture();
  const va=await f.recaps.get(f.actor(A),f.scope);
  assert.equal(va.state,"draft");assert.equal(va.version,1);assert.equal(va.generator,GENERATOR);
  assert.equal(va.revision,5);assert.equal(va.items.length,3);
  assert.match(va.summary,/^5 confirmed lines from your call\./);
  assert.doesNotMatch(va.summary,/\d{4}-\d{2}-\d{2}/);
  assert.equal(va.callAt,va.expiresAt-86400000);
  assert.equal(va.approvedAt,undefined);
  assert.deepEqual(va.sources.map(s=>[s.segmentId,s.speaker]),[["s2","other"],["s3","you"],["s4","other"]]);
  assert.deepEqual(va.items.map(i=>i.speaker),["other","you","other"]);
  const vb=await f.recaps.get(f.actor(B),f.scope);
  assert.deepEqual(vb.sources.map(s=>s.speaker),["you","other","you"]);
  assert.equal(await f.draftCol.countDocuments({}),2);
  assert.deepEqual(await f.recaps.get(f.actor(A),f.scope),va,"stable on re-read");
});

test("outsiders, wrong tenant, wrong epoch and unknown rooms get null and create nothing",async()=>{
  const f=await fixture();
  assert.equal(await f.recaps.get(f.actor(OUT),f.scope),null);
  assert.equal(await f.recaps.get({tenantId:"other",accountId:A},f.scope),null);
  assert.equal(await f.recaps.get(f.actor(A),{...f.scope,epoch:"33333333-3333-4333-8333-333333333333"}),null);
  assert.equal(await f.recaps.get(f.actor(A),{...f.scope,roomId:"44444444-4444-4444-8444-444444444444"}),null);
  assert.equal(await f.draftCol.countDocuments({}),0);
  assert.equal(await f.recaps.edit(f.actor(OUT),{...f.scope,version:1,summary:"x",items:[]}),null);
  assert.equal(await f.recaps.approve(f.actor(OUT),{...f.scope,version:1}),null);
});

test("an outsider probing a room does not purge the participants' drafts",async()=>{
  const f=await fixture();
  await f.recaps.get(f.actor(A),f.scope);
  await f.recaps.get(f.actor(OUT),f.scope);
  assert.equal(await f.draftCol.countDocuments({}),1);
});

const editBody=(v,f,over={})=>({...f.scope,version:v.version,summary:v.summary,items:v.items.map(({id,text,selected})=>({id,text,selected})),...over});

test("edit bumps version, returns to draft, and stale versions conflict",async()=>{
  const f=await fixture();
  const v1=await f.recaps.get(f.actor(A),f.scope);
  const v2=await f.recaps.edit(f.actor(A),editBody(v1,f,{summary:"  My own summary  ",items:v1.items.map((i,n)=>({id:i.id,text:n===0?"We agreed on blue.":i.text,selected:n!==2}))}));
  assert.equal(v2.version,2);assert.equal(v2.state,"draft");assert.equal(v2.summary,"My own summary");
  assert.deepEqual(v2.items.map(i=>[i.selected,i.edited]),[[true,true],[true,false],[false,false]]);
  assert.deepEqual(await f.recaps.edit(f.actor(A),editBody(v1,f)),{conflict:true});
  assert.deepEqual(await f.recaps.approve(f.actor(A),{...f.scope,version:1}),{conflict:true});
});

test("edit validation rejects unknown, duplicate or missing ids, bad types and over-long text",async()=>{
  const f=await fixture();
  const v=await f.recaps.get(f.actor(A),f.scope);
  const bad=async over=>assert.deepEqual(await f.recaps.edit(f.actor(A),editBody(v,f,over)),{invalid:true});
  await bad({items:[...editBody(v,f).items.slice(0,2),{id:"nope",text:"x",selected:true}]});
  await bad({items:editBody(v,f).items.slice(0,2)});
  await bad({items:[...editBody(v,f).items.slice(0,2),editBody(v,f).items[0]]});
  await bad({items:editBody(v,f).items.map((i,n)=>n?i:{...i,text:"x".repeat(501)})});
  await bad({items:editBody(v,f).items.map((i,n)=>n?i:{...i,text:"  "})});
  await bad({items:editBody(v,f).items.map((i,n)=>n?i:{...i,selected:"yes"})});
  await bad({items:editBody(v,f).items.map((i,n)=>n?i:{...i,extra:1})});
  await bad({summary:"x".repeat(2001)});
  await bad({summary:"   "});
  await bad({summary:5});
  assert.equal((await f.recaps.get(f.actor(A),f.scope)).version,1,"nothing changed");
});

test("approve is an explicit step; sharing is impossible before it; any edit invalidates it",async()=>{
  const f=await fixture();
  const v1=await f.recaps.get(f.actor(A),f.scope);
  assert.equal(await f.recaps.readApprovedForShare(f.actor(A),f.scope),null);
  const ap=await f.recaps.approve(f.actor(A),{...f.scope,version:v1.version});
  assert.equal(ap.state,"approved");assert.equal(ap.version,2);assert.equal(ap.approvedAt,f.now());
  const shared=await f.recaps.readApprovedForShare(f.actor(A),f.scope);
  assert.equal(shared.state,"approved");
  assert.deepEqual(await f.recaps.approve(f.actor(A),{...f.scope,version:2}),ap,"idempotent at current version");
  assert.deepEqual(await f.recaps.approve(f.actor(A),{...f.scope,version:1}),{conflict:true});
  const v3=await f.recaps.edit(f.actor(A),editBody(ap,f,{summary:"changed after approval"}));
  assert.equal(v3.state,"draft");assert.equal(v3.approvedAt,undefined);assert.equal(v3.version,3);
  assert.equal(await f.recaps.readApprovedForShare(f.actor(A),f.scope),null);
  assert.equal((await f.recaps.get(f.actor(A),f.scope)).approvedAt,undefined);
});

test("readApprovedForShare returns only selected items and never the other person's approval",async()=>{
  const f=await fixture();
  const v=await f.recaps.get(f.actor(A),f.scope);
  const e=await f.recaps.edit(f.actor(A),editBody(v,f,{items:v.items.map((i,n)=>({id:i.id,text:i.text,selected:n===0}))}));
  await f.recaps.approve(f.actor(A),{...f.scope,version:e.version});
  assert.equal((await f.recaps.readApprovedForShare(f.actor(A),f.scope)).items.length,1);
  assert.equal(await f.recaps.readApprovedForShare(f.actor(B),f.scope),null,"B's own draft is still unapproved");
  assert.equal((await f.recaps.get(f.actor(B),f.scope)).state,"draft");
});

test("approve needs a selected item",async()=>{
  const f=await fixture();
  const v=await f.recaps.get(f.actor(A),f.scope);
  const e=await f.recaps.edit(f.actor(A),editBody(v,f,{items:v.items.map(i=>({id:i.id,text:i.text,selected:false}))}));
  assert.deepEqual(await f.recaps.approve(f.actor(A),{...f.scope,version:e.version}),{invalid:true});
});

test("A's edits and approval never touch B's draft",async()=>{
  const f=await fixture();
  const va=await f.recaps.get(f.actor(A),f.scope);
  const vb=await f.recaps.get(f.actor(B),f.scope);
  await f.recaps.edit(f.actor(A),editBody(va,f,{summary:"A only"}));
  const after=await f.recaps.get(f.actor(B),f.scope);
  assert.deepEqual(after,vb);
});

test("revoking the lines deletes both drafts via the guarded history, and reads then 404",async()=>{
  const f=await fixture();
  await f.recaps.get(f.actor(A),f.scope);await f.recaps.get(f.actor(B),f.scope);
  assert.equal(await f.draftCol.countDocuments({}),2);
  assert.equal(await f.history.revoke(f.actor(OUT),f.scope),false);
  assert.equal(await f.draftCol.countDocuments({}),2,"outsider revoke purges nothing");
  assert.equal(await f.history.revoke(f.actor(A),f.scope),true);
  assert.equal(await f.draftCol.countDocuments({}),0);
  assert.equal(await f.recaps.get(f.actor(A),f.scope),null);
  assert.equal(await f.recaps.get(f.actor(B),f.scope),null);
});

test("every read re-checks lines: unguarded revoke still yields 404 and lazy purge of both drafts",async()=>{
  const f=await fixture();
  await f.recaps.get(f.actor(A),f.scope);await f.recaps.get(f.actor(B),f.scope);
  await f.baseHistory.revoke(f.actor(B),f.scope);
  assert.equal(await f.recaps.get(f.actor(A),f.scope),null);
  assert.equal(await f.draftCol.countDocuments({}),0);
  assert.equal(await f.recaps.get(f.actor(B),f.scope),null);
  const f2=await fixture();
  const v=await f2.recaps.get(f2.actor(A),f2.scope);
  await f2.baseHistory.revoke(f2.actor(A),f2.scope);
  assert.equal(await f2.recaps.edit(f2.actor(A),editBody(v,f2)),null);
  assert.equal(await f2.recaps.approve(f2.actor(A),{...f2.scope,version:1}),null);
  assert.equal(await f2.recaps.readApprovedForShare(f2.actor(A),f2.scope),null);
});

test("drafts expire with the lines (24h) and cannot be created after",async()=>{
  const f=await fixture();
  const v=await f.recaps.get(f.actor(A),f.scope);
  assert.equal(v.expiresAt,1_000_000+86400000);
  f.clock.t=1_000_000+86400000-1;
  assert.ok(await f.recaps.get(f.actor(A),f.scope));
  f.clock.t=1_000_000+86400000;
  assert.equal(await f.recaps.get(f.actor(A),f.scope),null);
  assert.equal(await f.recaps.get(f.actor(B),f.scope),null);
  assert.equal(await f.draftCol.countDocuments({}),0);
});

test("concurrent first reads yield one draft; concurrent edits conflict instead of overwriting",async()=>{
  const f=await fixture();
  const [x,y]=await Promise.all([f.recaps.get(f.actor(A),f.scope),f.recaps.get(f.actor(A),f.scope)]);
  assert.deepEqual(x,y);
  assert.equal(await f.draftCol.countDocuments({accountId:A}),1);
  const results=await Promise.all([1,2].map(n=>f.recaps.edit(f.actor(A),editBody(x,f,{summary:"edit "+n}))));
  assert.equal(results.filter(r=>r?.version===2).length+results.filter(r=>r?.conflict).length,2);
  assert.ok(results.some(r=>r?.version===2));
});

test("constructor refuses unusable dependencies",()=>{
  assert.throws(()=>createRecapDrafts({}),TypeError);
  assert.throws(()=>createRecapDrafts({history:{},collection:createMemoryCollection()}),TypeError);
});

test("lines removed while the first draft is being inserted leave no draft behind",async()=>{
  const f=await fixture();
  let reads=0;
  const history={...f.baseHistory,readFinalizedSpeech:async(...args)=>++reads===1?f.baseHistory.readFinalizedSpeech(...args):null};
  const recaps=createRecapDrafts({history,collection:f.draftCol,now:f.now});
  assert.equal(await recaps.get(f.actor(A),f.scope),null);
  assert.equal(await f.draftCol.countDocuments({}),0);
});
