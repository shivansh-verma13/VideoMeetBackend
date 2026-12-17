import assert from "node:assert/strict";
import {test} from "node:test";
import {createIndexedFictionalSpeech} from "./indexed-fictional-speech.mjs";
import {createSpeechCitedAnswer} from "./speech-cited-answer.mjs";
import {createConsentLedger} from "./consent-ledger.mjs";
import {createLiveAtlasVectorWriter,liveVectorTtlIndex} from "./live-atlas-vector-writer.mjs";

const scope={tenantId:"stage-team",roomId:"stage-room"};
const principal={tenantId:scope.tenantId,accountId:"stage-host"};
const guest={tenantId:scope.tenantId,accountId:"stage-guest"};
const clone=x=>structuredClone(x);

function fixture(options={}){
  let room=new Map(),rows=new Map(),calls=0,failCleanup=false;
  const staged=s=>s?.room??room;
  const current=s=>s?.rows??rows;
  const matches=(row,q)=>Object.entries(q).every(([k,v])=>v&&typeof v==="object"&&"$lt" in v?row[k]<v.$lt:row[k]===v);
  const client={startSession(){return {
    async withTransaction(run){
      this.room=clone(room);this.rows=clone(rows);
      const value=await run();
      room=this.room;rows=this.rows;
      return value;
    },
    async endSession(){},
  };}};
  const coll={
    async findOne(q,{session}={}){return clone(staged(session).get(q._id));},
    async replaceOne(q,row,{session}={}){
      const all=staged(session); const previous=all.get(q._id);
      if(!previous||!matches(previous,q))return {modifiedCount:0};
      all.set(q._id,clone(row));return {modifiedCount:1};
    },
    async insertOne(row,{session}={}){staged(session).set(row._id,clone(row));},
  };
  const vectors={
    async deleteMany(filter,{session}){
      assert.ok(session);if(failCleanup)throw Error("simulated storage unavailable");
      for(const [key,row] of current(session))if(matches(row,filter))current(session).delete(key);
    },
    async bulkWrite(ops,{session}){
      assert.ok(session);calls++;
      for(const {updateOne} of ops){
        assert.equal(updateOne.upsert,true);
        const id=updateOne.filter._id;
        if(!current(session).has(id))current(session).set(id,clone(updateOne.update.$setOnInsert));
      }
    },
  };
  const now=options.now??(()=>1000);
  const ledger=createConsentLedger(coll,{now});
  const dependencies={client,consentCollection:coll,vectors,now,
    dimensions:2,modelVersion:"fixture-v1",embedLocal:options.embedLocal??(async()=>[1,2])};
  const writer=createLiveAtlasVectorWriter(dependencies);
  const all=()=>[...rows.values()];
  return {dependencies,writer,ledger,all,seed:row=>rows.set(row._id,row),calls:()=>calls,fail:value=>{failCleanup=value;}};
}
async function agreed(f){
  const epoch=await f.writer.changeRoster({...scope,roster:[principal.accountId,guest.accountId],rosterSequence:1});
  const s={roomId:scope.roomId,epoch};
  for(const p of [principal,guest])assert.equal(await f.ledger.setConsent(p,{...s,granted:true}),true);
  const {revision}=await f.ledger.appendSpeech(principal,{...s,streamId:"test",ordinal:0,text:"Fictional Thursday delivery"});
  return {...s,revision,callDeadline:2000};
}

test("vector writer preserves exact scope, uses no text fields, and cannot extend expiry on retry",async()=>{
  const f=fixture(),s=await agreed(f);
  assert.equal(await f.writer.publish({tenantId:scope.tenantId,accountId:"stranger"},s),false);
  assert.equal(await f.writer.publish(principal,{...s,revision:s.revision+1}),false);
  assert.equal(await f.writer.publish(principal,{...s,callDeadline:999}),false);
  assert.equal(await f.writer.publish(principal,s),true);
  assert.equal(await f.writer.publish(principal,{...s,callDeadline:3000}),true);
  assert.equal(f.all().length,1);
  const [row]=f.all();
  assert.deepEqual(row.participantIds,[guest.accountId,principal.accountId]);
  assert.equal(row.generation,s.epoch);
  assert.equal(row.revision,s.revision);
  assert.deepEqual(row.expiresAt,new Date(2000));
  assert.deepEqual(liveVectorTtlIndex,{key:{expiresAt:1},name:"live_vector_expires",expireAfterSeconds:0});
  assert.equal(row.text,undefined);
  assert.equal(row.speakerId,undefined);
  const {revision}=await f.ledger.appendSpeech(principal,{...s,streamId:"test",ordinal:1,text:"Fictional Friday revision"});
  assert.equal(await f.writer.publish(principal,{...s,revision}),true);
  assert.deepEqual(f.all().map(row=>row.revision),[revision,revision]);
});

test("either participant can withdraw; transaction erases only that scope and rolls back on cleanup failure",async()=>{
  const f=fixture(),s=await agreed(f);
  assert.equal(await f.writer.publish(principal,s),true);
  f.seed({...f.all()[0],_id:"other-tenant",tenantId:"another-team"});
  f.seed({...f.all()[0],_id:"other-epoch",generation:"another-epoch"});
  f.fail(true);
  await assert.rejects(f.writer.withdraw(guest,s),/storage unavailable/);
  assert.ok(await f.ledger.readRevision(guest,s));
  assert.equal(f.all().length,3);
  f.fail(false);
  assert.equal(await f.writer.withdraw(guest,s),true);
  assert.equal(await f.ledger.readRevision(guest,s),null);
  assert.equal(await f.writer.publish(principal,s),false);
  assert.deepEqual(f.all().map(row=>row._id),["other-tenant","other-epoch"]);
});

test("withdrawal during embedding cannot publish the old consent epoch",async()=>{
  let finish,start;
  const started=new Promise(resolve=>{start=resolve;});
  const f=fixture({embedLocal:async()=>{start();return new Promise(resolve=>{finish=resolve;});}});
  const s=await agreed(f);
  const out=f.writer.publish(principal,s);
  await started;
  assert.equal(await f.writer.withdraw(guest,s),true);
  finish([1,2]);
  assert.equal(await out,false);
  assert.equal(f.calls(),0);
});

test("roster close removes live vectors; intentionally finalized recaps do not preserve live embeddings",async()=>{
  for(const keep of [false,true]){
    const f=fixture(),s=await agreed(f);
    assert.equal(await f.writer.publish(principal,s),true);
    if(keep){
      for(const p of [principal,guest])assert.equal(await f.ledger.allowPostCallRecap(p,s),true);
      assert.equal(await f.writer.finishForRecap({...scope,epoch:s.epoch}),s.revision);
      assert.ok(await f.ledger.readFinalizedSpeech(principal,s));
    }else{
      await f.writer.changeRoster({...scope,roster:[],rosterSequence:2});
      assert.equal(await f.ledger.readRevision(principal,s),null);
    }
    assert.equal(f.all().length,0);
  }
});

test("single-owner fictional review publishes only signaling-owned current revisions, and closes through the writer", async()=>{
  let time=1000, failEmbed=false;
  const f=fixture({now:()=>time,embedLocal:async()=>{
    if(failEmbed)throw Error("test model unavailable");
    return [1,2];
  }});
  assert.throws(()=>createIndexedFictionalSpeech(f.dependencies),/Fictional/);
  const {ledger,verifiedCallConsent:controller,publishLatest}=createIndexedFictionalSpeech({
    ...f.dependencies, explicitlyFictional:true,
    findVerifiedScope:async accountIds=>({tenantId:scope.tenantId,accountIds,fictional:true}),
  });
  const socket=p=>({connected:true,data:{userId:p.accountId}});
  const call={expiresAt:2000};
  const start=async call=>{
    const {roomId}=await controller.answered(call,socket(principal),socket(guest));
    const consent=await controller.fictionalControl({accountId:principal.accountId});
    for(const p of [principal,guest]){
      await controller.fictionalControl({accountId:p.accountId,expected:{roomId,epoch:consent.epoch},granted:true});
    }
    return {roomId,epoch:consent.epoch};
  };
  const refs=await start(call);
  const append=ordinal=>ledger.appendSpeech(principal,{...refs,streamId:"fixture",ordinal,text:"The fictional budget review is Thursday."});
  const first=await append(0);
  assert.equal(await publishLatest({expiresAt:2000},principal),"lexical");
  assert.equal(await publishLatest(call,{...principal,accountId:"outsider"}),"lexical");
  assert.equal(f.calls(),0);
  assert.equal(await publishLatest(call,principal),"indexed");
  assert.equal(f.all()[0].revision,first.revision);
  assert.deepEqual(f.all()[0].expiresAt,new Date(2000));

  const current=await append(1);
  failEmbed=true;
  assert.equal(await publishLatest(call,principal),"lexical");
  const answer=await createSpeechCitedAnswer(ledger)(guest,{...refs,revision:current.revision},"When is the budget review?");
  assert.equal(answer.status,"cited_excerpts");
  assert.ok(answer.evidence.every(e=>e.ref.revision===current.revision));
  failEmbed=false;
  assert.equal(await publishLatest(call,guest),"indexed");
  assert.ok(f.all().every(row=>row.revision===current.revision));

  f.fail(true);
  await assert.rejects(controller.fictionalControl({accountId:guest.accountId,expected:refs,granted:false}),/storage unavailable/);
  assert.equal(f.all().length,2);
  f.fail(false);
  assert.equal((await controller.fictionalControl({accountId:guest.accountId,expected:refs,granted:false})).consented,false);
  assert.equal(await publishLatest(call,principal),"lexical");
  assert.equal(f.all().length,0);
  await controller.ended(call);

  const old={expiresAt:2100};
  const closing=await start(old);
  await ledger.appendSpeech(principal,{...closing,streamId:"fixture",ordinal:0,text:"Fictional cleanup."});
  assert.equal(await publishLatest(old,guest),"indexed");
  time=2100;
  assert.equal(await publishLatest(old,guest),"lexical");
  await controller.ended(old);
  assert.equal(f.all().length,0);
  assert.equal(await publishLatest(old,guest),"lexical");

  const noDeadline={};
  const lexicalRefs=await start(noDeadline);
  await ledger.appendSpeech(principal,{...lexicalRefs,streamId:"fixture",ordinal:0,text:"Fictional lexical only."});
  assert.equal(await publishLatest(noDeadline,guest),"lexical");
  assert.equal(f.all().length,0);
});

test("a signaling deadline reached during embedding never publishes the snapshot",async()=>{
  let time=1000, unblock, began;
  const ready=new Promise(resolve=>{began=resolve;});
  const f=fixture({now:()=>time,embedLocal:async()=>{
    began();
    return new Promise(resolve=>{unblock=resolve;});
  }});
  const {ledger,verifiedCallConsent:controller,publishLatest}=createIndexedFictionalSpeech({
    ...f.dependencies,explicitlyFictional:true,
    findVerifiedScope:async accountIds=>({tenantId:scope.tenantId,accountIds,fictional:true}),
  });
  const sock = p => ({connected:true,data:{userId:p.accountId}});
  const call={expiresAt:1100};
  const {roomId}=await controller.answered(call,sock(principal),sock(guest));
  const {epoch}=await controller.fictionalControl({accountId:principal.accountId});
  for(const p of [principal,guest]){
    await controller.fictionalControl({accountId:p.accountId,expected:{roomId,epoch},granted:true});
  }
  await ledger.appendSpeech(principal,{roomId,epoch,streamId:"fixture",ordinal:0,text:"Fictional deadline."});
  const task=publishLatest(call,principal);
  await ready;
  assert.equal(await publishLatest(call,guest),"lexical");
  time=1100;
  unblock([1,2]);
  assert.equal(await task,"lexical");
  assert.equal(f.calls(),0);
  await controller.ended(call);
});
