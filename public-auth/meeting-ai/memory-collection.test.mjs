import assert from "node:assert/strict";
import test from "node:test";
import {createMemoryCollection} from "./memory-collection.mjs";

test("insertOne rejects duplicate _id with Mongo code 11000 and isolates stored copies",async()=>{
  const c=createMemoryCollection();
  const doc={_id:"a",n:1,nested:{x:1}};
  assert.equal((await c.insertOne(doc)).acknowledged,true);
  doc.nested.x=99;
  assert.equal((await c.findOne({_id:"a"})).nested.x,1);
  await assert.rejects(c.insertOne({_id:"a"}),{code:11000});
  const got=await c.findOne({_id:"a"});got.n=5;
  assert.equal((await c.findOne({_id:"a"})).n,1);
});

test("filters: equality, array-contains, $gt on numbers and Dates, $in, $ne",async()=>{
  const c=createMemoryCollection();
  await c.insertOne({_id:"1",people:["x","y"],n:5,at:new Date(1000),s:"r"});
  await c.insertOne({_id:"2",people:["y","z"],n:9,at:new Date(5000),s:"p"});
  assert.equal(await c.countDocuments({people:"y"}),2);
  assert.equal(await c.countDocuments({people:"x"}),1);
  assert.equal(await c.countDocuments({n:{$gt:5}}),1);
  assert.equal(await c.countDocuments({at:{$gt:new Date(2000)}}),1);
  assert.equal(await c.countDocuments({n:{$gt:1,$lt:9}}),1);
  assert.equal(await c.countDocuments({s:{$in:["r","q"]}}),1);
  assert.equal(await c.countDocuments({s:{$ne:"r"}}),1);
  assert.equal(await c.countDocuments({people:{$gt:"y"}}),1);
  await assert.rejects(c.findOne({n:{$regex:"x"}}),TypeError);
});

test("find supports projection, sort and limit",async()=>{
  const c=createMemoryCollection();
  for(const [i,n] of [["a",3],["b",1],["c",2]])await c.insertOne({_id:i,n,secret:"s"});
  const rows=await c.find({}, {projection:{n:1},sort:{n:-1},limit:2}).toArray();
  assert.deepEqual(rows,[{_id:"a",n:3},{_id:"c",n:2}]);
  assert.deepEqual(await c.find({}).sort({n:1}).limit(1).toArray().then(r=>r.map(x=>x._id)),["b"]);
  assert.equal((await c.findOne({_id:"a"},{projection:{secret:0}})).secret,undefined);
});

test("updateOne applies $set/$unset and reports matchedCount",async()=>{
  const c=createMemoryCollection();
  await c.insertOne({_id:"a",v:1,gone:"x"});
  const r=await c.updateOne({_id:"a",v:1},{$set:{v:2},$unset:{gone:""}});
  assert.deepEqual([r.acknowledged,r.matchedCount],[true,1]);
  assert.deepEqual(await c.findOne({_id:"a"}),{_id:"a",v:2});
  assert.equal((await c.updateOne({_id:"a",v:1},{$set:{v:3}})).matchedCount,0);
  await assert.rejects(c.updateOne({_id:"a"},{$inc:{v:1}}),TypeError);
});

test("deleteOne and deleteMany remove matching rows",async()=>{
  const c=createMemoryCollection();
  await c.insertOne({_id:"a",r:"1"});await c.insertOne({_id:"b",r:"1"});await c.insertOne({_id:"c",r:"2"});
  assert.equal((await c.deleteMany({r:"1"})).deletedCount,2);
  assert.equal((await c.deleteOne({_id:"zz"})).deletedCount,0);
  assert.equal(await c.countDocuments({}),1);
});

test("purgeAt in the past behaves as deleted (TTL) and frees the _id",async()=>{
  let t=1000;
  const c=createMemoryCollection({now:()=>t});
  await c.insertOne({_id:"a",purgeAt:new Date(2000)});
  assert.ok(await c.findOne({_id:"a"}));
  t=2000;
  assert.equal(await c.findOne({_id:"a"}),null);
  assert.equal((await c.insertOne({_id:"a",purgeAt:new Date(9000)})).acknowledged,true);
});
