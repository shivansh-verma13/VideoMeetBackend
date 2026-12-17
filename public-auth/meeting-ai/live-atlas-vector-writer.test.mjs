import assert from "node:assert/strict";
import {test} from "node:test";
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
  const writer=createLiveAtlasVectorWriter({client,consentCollection:coll,vectors,now,
    dimensions:2,modelVersion:"fixture-v1",embedLocal:options.embedLocal??(async()=>[1,2])});
  const all=()=>[...rows.values()];
  return {writer,ledger,all,seed:row=>rows.set(row._id,row),calls:()=>calls,fail:value=>{failCleanup=value;}};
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
