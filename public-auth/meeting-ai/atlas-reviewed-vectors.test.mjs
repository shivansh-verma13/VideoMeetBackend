import test from "node:test";
import assert from "node:assert/strict";
import {createAtlasReviewedVectors,atlasDefinition,atlasIndexName} from "./atlas-reviewed-vectors.mjs";

const embedding=[1,...Array(63).fill(0)];
const receipt={_id:"history",tenantId:"public-videomeet",roomId:"room",epoch:"epoch",revision:1,
  participantIds:["alice","bob"],expiresAt:Date.now()+100000,segments:[{segmentId:"line",text:"Approved words."}]};
function fixture(){
  const state={indexes:[],writes:[],updates:[],deletes:[],pipeline:null};
  const collection={
    createIndex:async()=>{},
    listSearchIndexes:()=>({toArray:async()=>state.indexes}),
    createSearchIndex:async index=>{state.indexes=[{...index,queryable:false,status:"BUILDING"}];},
    bulkWrite:async rows=>state.writes.push(...rows),
    deleteMany:async filter=>state.deletes.push(filter),
    aggregate:pipeline=>{state.pipeline=pipeline;return {toArray:async()=>[
      {roomId:"room",epoch:"epoch",revision:1,segmentId:"line",score:.91}]};}
  };
  const historyCollection={
    find:()=>({async *[Symbol.asyncIterator](){yield receipt;}}),
    updateOne:async(filter,update)=>{state.updates.push({filter,update});return {matchedCount:1};}
  };
  const atlas=createAtlasReviewedVectors({collection,historyCollection,
    semantic:{dimension:64,embed:()=>embedding},transaction:fn=>fn({session:"fixture"})});
  return {atlas,state};
}
test("creates a cosine index and backfills only scoped references without transcript text",async()=>{
  const {atlas,state}=fixture();await atlas.ensure();
  assert.equal(state.indexes[0].name,atlasIndexName);
  assert.deepEqual(state.indexes[0].definition,atlasDefinition);
  assert.equal(state.updates[0].filter.state,"retained");
  const row=state.writes[0].replaceOne.replacement;
  assert.deepEqual(row.embedding,embedding);assert.equal("text" in row,false);
  assert.equal(await atlas.ready(),false);
});
test("queries only authorized exact revisions and returns references for revalidation",async()=>{
  const {atlas,state}=fixture();await atlas.ensure();
  Object.assign(state.indexes[0],{queryable:true,status:"READY"});
  const actor={tenantId:"public-videomeet",accountId:"alice"};
  const scopes=[{roomId:"room",epoch:"epoch",revision:1}];
  const hits=await atlas.search(actor,{scopes,vector:embedding});
  const search=state.pipeline[0].$vectorSearch;
  assert.equal(search.index,atlasIndexName);
  assert.deepEqual(search.filter.$and[0],{tenantId:"public-videomeet"});
  assert.deepEqual(search.filter.$and[1],{participantIds:"alice"});
  assert.deepEqual(search.filter.$and[3],{$or:scopes});
  assert.equal(hits[0].ref.segmentId,"line");
  assert.deepEqual(await atlas.search({...actor,tenantId:"other"},{scopes,vector:embedding}),[]);
  assert.deepEqual(await atlas.search(actor,{scopes,vector:[NaN]}),[]);
});
test("probe runs the same vector pipeline in an isolated tenant and removes its row",async()=>{
  let doc,deleted,pipeline;
  const collection={
    listSearchIndexes:()=>({toArray:async()=>[{status:"READY",queryable:true}]}),
    insertOne:async row=>{doc=row;},
    aggregate:p=>{pipeline=p;return {toArray:async()=>[{segmentId:doc.segmentId}]};},
    deleteOne:async filter=>{deleted=filter;}
  };
  const atlas=createAtlasReviewedVectors({collection,historyCollection:{},transaction:async()=>{},
    semantic:{dimension:64,embed:()=>embedding}});
  atlas.startProbe();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(atlas.probeStatus(),"passed");
  assert.equal(doc.tenantId,"videomeet-index-probe");
  assert.equal(pipeline[0].$vectorSearch.filter.$and[0].tenantId,doc.tenantId);
  assert.equal(deleted._id,doc._id);
});
