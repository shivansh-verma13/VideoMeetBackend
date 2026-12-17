import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createConsentLedger} from "../public-auth/meeting-ai/consent-ledger.mjs";
import {createRetainedDraftComposer} from "../public-auth/meeting-ai/retained-draft-composer.mjs";
import {openFictionalExportApprovals} from "./persistent-export-approval.mjs";

async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),"review-export-"));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,"export.db");
  const map=new Map();
  let time=Date.UTC(2026,11,17);
  const ledger=createConsentLedger({
    async findOne({_id}) {return structuredClone(map.get(_id)??null);},
    async insertOne(doc){map.set(doc._id,structuredClone(doc));},
    async replaceOne({_id,version}, doc){
      if (map.get(_id)?.version!==version) return {modifiedCount:0};
      map.set(_id,structuredClone(doc));return {modifiedCount:1};
    },
  },{now:()=>time});
  const tenantId="review", roomId="sample";
  const people=["owner","guest"].map(accountId=>({accountId,tenantId}));
  const epoch=await ledger.setRoom({tenantId,roomId,rosterSequence:1,roster:people.map(p=>p.accountId)});
  const call={roomId,epoch};
  for (const p of people) assert.equal(await ledger.setConsent(p,{...call,granted:true}),true);
  for (const p of people) assert.equal(await ledger.allowPostCallRecap(p,call),true);
  const text="We decided to keep the sidebar visible.";
  await ledger.appendSpeech(people[0],{...call,streamId:"stream",ordinal:0,text});
  const revision=await ledger.finishForPostCallRecap({tenantId,...call});
  const refs={...call,revision};
  const expiresAt=time+86_400_000;
  const compose=createRetainedDraftComposer(ledger);
  let mode="fictional-review", altered=false;
  let hook=async()=>{};
  const readCurrentRecap=async(userId,expected)=>{
    if(userId!=="owner")return null;
    const draft=await compose({tenantId,accountId:userId},expected,"recap");
    if(draft.status!=="draft")return null;
    const evidence=await ledger.readFinalizedSpeech(people[0],expected);
    if(!evidence)return null;
    await hook();
    return {mode,userId,recap:expected,expiresAt,title:"Fictional recap",
      body:altered?"Unexpected change":draft.sections.flatMap(s=>s.items.map(i=>i.text)).join("\n"),
      sources:draft.evidence.map(({ref:{meetingId,segmentId}})=>({meetingId,segmentId})),
      segmentIds:evidence.segments.map(s=>s.segmentId)};
  };
  const open=()=>openFictionalExportApprovals(path,{readCurrentRecap,now:()=>time});
  return {path,open,text,refs,call,ledger,people,expire:()=>{time=expiresAt;},
    setMode:value=>{mode=value;},alter:()=>{altered=true;},hook:fn=>{hook=fn;}};
}

const approve=(store,refs)=>store.approveRecap("owner",refs,"approve-this-recap");
const optIn=(store,id,refs)=>store.optIn("owner",id,refs,"allow-fictional-notes-export");

test("durable approval never implies Notes opt-in, is owner and exact-revision scoped, and saves nothing",async t=>{
  const f=await fixture(t);
  let store=f.open();
  const approval=await approve(store,f.refs);
  const {proposalId:id}=approval;
  assert.deepEqual(approval,{proposalId:id,recap:f.refs,expiresAt:Date.UTC(2026,11,18),
    exportOptIn:false,saved:false,mode:"fictional-review"});
  store.close();
  store=f.open();
  try {
    assert.equal(await store.readFictionalApproval("owner",id),null);
    assert.equal(await store.optIn("guest",id,f.refs,"allow-fictional-notes-export"),false);
    assert.equal(await optIn(store,id,{...f.refs,revision:f.refs.revision+1}),false);
    assert.equal(await store.optIn("owner",id,f.refs,"approve-this-recap"),false);
    assert.equal(await optIn(store,id,f.refs),true);
  } finally {store.close();}
  store=f.open();
  try {
    const checked=await store.readFictionalApproval("owner",id);
    assert.equal(checked.body,f.text);
    assert.deepEqual(checked.recap,f.refs);
    assert.equal(checked.sources.length,1);
    assert.equal((await approve(store,f.refs)).proposalId,id);
    assert.equal(await store.readFictionalApproval("guest",id),null);
    assert.doesNotMatch(readFileSync(f.path,"utf8"),/sidebar|Fictional recap/);
  } finally {store.close();}
});

test("withdrawal, mutation, expiry and non-fictional evidence fail closed",async t=>{
  for(const mode of ["withdraw","mutate","expire","real"]){
    const f=await fixture(t);const store=f.open();
    try{
      const {proposalId:id}=await approve(store,f.refs);
      assert.equal(await optIn(store,id,f.refs),true);
      if(mode==="withdraw")await f.ledger.withdrawPostCallRecap(f.people[1],f.call);
      if(mode==="mutate")f.alter();
      if(mode==="expire")f.expire();
      if(mode==="real")f.setMode("production");
      assert.equal(await store.readFictionalApproval("owner",id),null);
      assert.equal(await optIn(store,id,f.refs),false);
      if(mode==="expire")assert.equal(store.purgeExpired(),1);
    } finally {store.close();}
  }
});

test("revoke wins if it arrives during a lookup; old proof cannot revive under the same exact revision",async t=>{
  const f=await fixture(t);const store=f.open();
  try {
    const {proposalId:id}=await approve(store,f.refs);
    await optIn(store,id,f.refs);
    f.hook(async()=>{assert.equal(store.revoke("owner",id),true);f.hook(async()=>{});});
    assert.equal(await store.readFictionalApproval("owner",id),null);
    assert.equal(await approve(store,f.refs),null);
    assert.equal(await optIn(store,id,f.refs),false);
  } finally {store.close();}
});
