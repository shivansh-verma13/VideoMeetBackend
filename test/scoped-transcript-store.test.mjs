import test from "node:test";
import assert from "node:assert/strict";
import {scopedTranscriptStore} from "../lib/scoped-transcript-store.mjs";

function fakeMongo() {
  const documents=new Map();
  return {
    async findOne({_id}) {return structuredClone(documents.get(_id)??null);},
    async insertOne(doc) {
      if(documents.has(doc._id))throw Object.assign(Error("duplicate"),{code:11000});
      documents.set(doc._id,structuredClone(doc));
    },
    async updateOne(filter,{$set}) {
      const doc=documents.get(filter._id);
      if (!doc||!Object.entries(filter).every(([k,v])=>typeof v==="object"?doc[k]<v.$lt:doc[k]===v))return {modifiedCount:0};
      Object.assign(doc,structuredClone($set));
      return {modifiedCount:1};
    },
  };
}
const primary={tenantId:"fictional_team",accountId:"fictional_member"}, other={tenantId:"other_team",accountId:"fictional_member"};
const meetingId="mock_moon_sail",scope={tenantId:primary.tenantId,meetingId};
const segment={segmentId:"launch",startMs:1000,endMs:3000,text:"On Thursday the fictional moon sail can launch."};

test("same meeting ID in different tenants and participant gating remain enforced across instances",async()=>{
  const collection=fakeMongo(),a=scopedTranscriptStore(collection),b=scopedTranscriptStore(collection);
  const generation=await a.begin({...scope,participants:[primary.accountId]});
  await a.publish({...scope,generation,revision:0,segments:[segment]});
  const hits=await b.search(primary,{meetingIds:[meetingId],query:"moon sail"});
  assert.equal(hits.length,1);
  assert.equal(hits[0].score,2);
  assert.equal(hits[0].segment.text,segment.text);
  assert.deepEqual(await b.search({...primary,accountId:"not_a_participant"},{meetingIds:[meetingId],query:"moon sail"}),[]);
  assert.deepEqual(await b.search(other,{meetingIds:[meetingId],query:"moon sail"}),[]);
  assert.equal(await b.cite(other,hits[0].ref),null);
  const otherScope={tenantId:other.tenantId,meetingId};
  const otherGen=await a.begin({...otherScope,participants:[other.accountId]});
  assert.notEqual(otherGen,generation);
  await a.publish({...otherScope,generation:otherGen,revision:0,segments:[{...segment,text:"Moon appears in a separate fictional meeting."}]});
  assert.match((await b.search(other,{meetingIds:[meetingId],query:"moon"}))[0].segment.text,/separate/);
  assert.equal(await b.cite(other,hits[0].ref),null);
});

test("a revision never retargets an exact citation; revocation rejects late writes and erases text",async()=>{
  const collection=fakeMongo(),a=scopedTranscriptStore(collection);
  const generation=await a.begin({...scope,participants:[primary.accountId]});
  const publish=(revision,text)=>a.publish({...scope,generation,revision,segments:[{...segment,text}]});
  await publish(0,"Thursday moon sail");
  const old=(await a.search(primary,{meetingIds:[meetingId],query:"moon sail"}))[0].ref;
  assert.equal((await a.cite(primary,old)).text,"Thursday moon sail");
  assert.equal(await publish(1,"Friday moon sail"),true);
  assert.equal(await publish(0,"Late worker"),false);
  assert.equal(await a.cite(primary,old),null);
  const current=(await a.search(primary,{meetingIds:[meetingId],query:"moon sail"}))[0].ref;
  assert.equal(await a.revoke({...scope,generation}),true);
  assert.equal(await publish(2,"Late worker"),false);
  assert.equal(await a.cite(primary,current),null);
  assert.deepEqual(await a.search(primary,{meetingIds:[meetingId],query:"moon sail"}),[]);
  assert.deepEqual((await collection.findOne({_id:JSON.stringify([scope.tenantId,meetingId])})).segments,[]);
  assert.equal(await a.begin({...scope,participants:[primary.accountId]}),null);
});
