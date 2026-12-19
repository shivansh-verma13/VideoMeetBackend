import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readPinnedManifest,createPinnedFixtureAdapter,openPinnedFixtureAdapter,privateAtlasStartupStage,validatePreviewAtlasUri,STAGING_VECTOR_QUESTION} from "./private-staging-atlas.js";
const v=[1,...Array(383).fill(0)];
const model="minilm_l6_b93c588d2682bc2c3ced0fae8a50f3f48004185a";
const example={
 dryRun:true,database:"videomeet_ai_staging",collection:"transcript_vectors",index:"videomeet_transcript_vectors",
 model,dimensions:384,docsSha256:"a".repeat(64),queryVector:v,
 documents:[["a","sail"],["a","budget"],["b","decoy"]].map(([tenant,seg])=>({
 _id:"atlas_fixture_"+seg,tenantId:"atlas_fixture_tenant_"+tenant,participantIds:["atlas_fixture_account_"+tenant],
 meetingId:"atlas_fixture_meeting_"+tenant,current:true,modelVersion:model,generation:"atlas_fixture_gen_"+tenant,
 revision:0,segmentId:"atlas_fixture_"+seg,embedding:v}))
};

test("connects nowhere when the read-only URI or manifest pin is absent",async()=>{
 const forbidden=()=>{throw Error("no remote connection or file read allowed");};
 assert.equal(await openPinnedFixtureAdapter({}, {read:forbidden,Client:forbidden}),null);
 assert.equal(await openPinnedFixtureAdapter({VIDEOMEET_AI_ATLAS_READONLY_URI:"fake"}, {read:forbidden,Client:forbidden}),null);
 assert.throws(()=>validatePreviewAtlasUri("mongodb+srv://fictional:example@example.mongodb.net/videomeet_public"));
 assert.throws(()=>validatePreviewAtlasUri("mongodb+srv://fictional:example@elsewhere.net/videomeet_ai_staging"));
});
test("manifest pin refuses modified bytes and unrelated or malformed fixtures",()=>{
 const bytes=Buffer.from(JSON.stringify(example));
 const sha=createHash("sha256").update(bytes).digest("hex");
 assert.deepEqual(readPinnedManifest(bytes,sha),example);
 assert.throws(()=>readPinnedManifest(bytes,"b".repeat(64)));
 const modified=Buffer.from(JSON.stringify({...example,collection:"unrelated"}));
 assert.throws(()=>readPinnedManifest(modified,createHash("sha256").update(modified).digest("hex")));
});
test("only approved scope and released exact segment IDs can be remapped; uses find and vector search only",async()=>{
 const events=[];
 const collection={
  find(filter,opts){events.push({filter,opts});return{limit(n){assert.equal(n,3);return this;},async toArray(){return example.documents;}};},
  aggregate(pipeline,opts){events.push({pipeline,opts});return{async toArray(){
   return [example.documents[2],example.documents[0]].map(x=>({...x,score:.92}));
  }};}
 };
 const adapter=await createPinnedFixtureAdapter({collection,manifest:example});
 assert.equal(adapter.isReady(),true);
 assert.deepEqual(events[0].filter,{_id:{$in:["atlas_fixture_sail","atlas_fixture_budget","atlas_fixture_decoy"]}});
 assert.deepEqual(events[1].pipeline[0].$vectorSearch.filter,{$and:[
  {tenantId:{$eq:"atlas_fixture_tenant_a"}},{participantIds:{$eq:"atlas_fixture_account_a"}},
  {meetingId:{$in:["atlas_fixture_meeting_a"]}},{current:{$eq:true}},{modelVersion:{$eq:model}}
 ]});
 const vector=await adapter.embedLocal(STAGING_VECTOR_QUESTION);
 await assert.rejects(adapter.embedLocal("send a real note"));
 const scope={meetingId:"today",generation:"local-run",revision:3};
 const rows=await adapter.search({accountId:"fixture-user",tenantId:"fixture-run"},{meetingIds:["today"],vector,scope,allowedSegmentIds:["sail"]});
 assert.deepEqual(rows,[{score:.92,ref:{type:"meetingSegment",meetingId:"today",generation:"local-run",revision:3,segmentId:"sail"}}]);
 assert.deepEqual(await adapter.search({}, {meetingIds:["today"],vector,scope,allowedSegmentIds:[]}),[]);
 assert.deepEqual(await adapter.search({}, {meetingIds:["unrelated"],vector,scope,allowedSegmentIds:["sail"]}),[]);
});

test("a pinned quantized vector passes norm validation without accepting a different regenerated fixture",async()=>{
 const trueValue=1/Math.sqrt(384), quantized=Math.round(trueValue*512)/512;
 const quant=Array(384).fill(quantized);
 assert.ok(Math.abs(Math.hypot(...quant)-1)>.0011);
 const fixture={...example,queryVector:quant,documents:example.documents.map(d=>({...d,embedding:quant}))};
 const bytes=Buffer.from(JSON.stringify(fixture));
 const manifest=readPinnedManifest(bytes,createHash("sha256").update(bytes).digest("hex"));
 const regenerated=fixture.documents.map(d=>({...d,embedding:Array(384).fill(trueValue)}));
 const collection={find(){return{limit(){return this;},async toArray(){return regenerated;}};},
  aggregate(){throw Error("must fail before probing");}};
 await assert.rejects(createPinnedFixtureAdapter({collection,manifest}),/fixture check failed/);
});

test("startup diagnostics separate read, network, authorization, and vector failures without logging driver text",async()=>{
 const cases=[
  {throwRead:{name:"MongoServerSelectionError"}, stage:"server_selection"},
  {throwRead:{code:18}, stage:"authentication"},
  {throwRead:{code:13}, stage:"read_permission"},
  {throwRead:{name:"MongoNetworkTimeoutError"}, stage:"timeout"},
  {throwRead:{name:"MongoNetworkError"}, stage:"transport"},
  {throwRead:{}, stage:"fixture_read"},
  {rows:[], stage:"fixture_mismatch"},
  {throwVector:true, stage:"vector_query"},
  {results:[], stage:"vector_result"}
 ];
 for(const c of cases){
  const syntheticMarker="never-forward-driver-detail";
  const collection={
   find(){return{limit(){return this;},async toArray(){
    if(c.throwRead)throw Object.assign(Error(syntheticMarker),c.throwRead);
    return c.rows??example.documents;
   }};},
   aggregate(){return{async toArray(){if(c.throwVector)throw Error(syntheticMarker);return c.results;}};}
  };
  await assert.rejects(createPinnedFixtureAdapter({collection,manifest:example}),error=>{
   assert.equal(privateAtlasStartupStage(error),c.stage);
   assert.doesNotMatch(String(error),/never-forward-driver-detail/);
   assert.equal(error.cause,undefined);
   return true;
  });
 }
 assert.equal(privateAtlasStartupStage({stage:"not-allowlisted"}),"unknown");
});

test("configuration diagnostics fail before a network client can start",async()=>{
 const noClient=()=>assert.fail("no Atlas client may be created");
 const pin="c".repeat(64);
 await assert.rejects(openPinnedFixtureAdapter({VIDEOMEET_AI_ATLAS_READONLY_URI:"not-a-uri",
  VIDEOMEET_AI_ATLAS_FIXTURE_SHA256:pin},{Client:noClient}),e=>privateAtlasStartupStage(e)==="uri_configuration");
 // Fictional dummy URI is built at test runtime and never opened.
 const bytes=Buffer.from(JSON.stringify(example));
 await assert.rejects(openPinnedFixtureAdapter({VIDEOMEET_AI_ATLAS_READONLY_URI:
  "mongodb+srv://" + ["fictional","fixture"].join(":") + "@example.mongodb.net/videomeet_ai_staging",
  VIDEOMEET_AI_ATLAS_FIXTURE_SHA256:pin},{read:async()=>bytes,Client:noClient}),
 e=>privateAtlasStartupStage(e)==="manifest");
});

test("connection failures never issue a fixture command, and Atlas bad-auth details stay private",async()=>{
 const bytes=Buffer.from(JSON.stringify(example));
 const env={
  VIDEOMEET_AI_ATLAS_READONLY_URI: "mongodb+srv://" + ["fictional","fixture"].join(":") + "@example.mongodb.net/videomeet_ai_staging",
  VIDEOMEET_AI_ATLAS_FIXTURE_SHA256: createHash("sha256").update(bytes).digest("hex")
 };
 const events=[];
 class FailingClient {
  constructor(_uri,options){assert.equal(options.serverSelectionTimeoutMS,8000);events.push("new");}
  async connect(){events.push("connect");throw Object.assign(Error("bad auth: authentication failed (synthetic private detail)"),{code:8000});}
  db(){assert.fail("must not read before connection succeeds");}
  async close(){events.push("close");}
 }
 await assert.rejects(openPinnedFixtureAdapter(env,{Client:FailingClient,read:async()=>bytes}),e=>{
  assert.equal(privateAtlasStartupStage(e),"authentication");
  assert.doesNotMatch(String(e),/synthetic private detail/);
  return true;
 });
 assert.deepEqual(events,["new","connect","close"]);
});

test("one authenticated connection is established before the same pinned read and vector check",async()=>{
 const bytes=Buffer.from(JSON.stringify(example));
 const env={
  VIDEOMEET_AI_ATLAS_READONLY_URI: "mongodb+srv://" + ["fictional","fixture"].join(":") + "@example.mongodb.net/videomeet_ai_staging",
  VIDEOMEET_AI_ATLAS_FIXTURE_SHA256: createHash("sha256").update(bytes).digest("hex")
 };
 const order=[];
 class WorkingClient {
  async connect(){order.push("connect");}
  db(name){
   assert.equal(name,"videomeet_ai_staging");
   return { collection(name){
    assert.equal(name,"transcript_vectors");
    return {
     find(){order.push("find");return{limit(){return this;},async toArray(){return example.documents;}};},
     aggregate(){order.push("vector");return{async toArray(){return [{...example.documents[0],score:.9}];}};}
    };
   }};
  }
  async close(){order.push("close");}
 }
 const a=await openPinnedFixtureAdapter(env,{Client:WorkingClient,read:async()=>bytes});
 assert.equal(a.isReady(),true);
 await a.close();
 assert.deepEqual(order,["connect","find","vector","close"]);
});
