import assert from "node:assert/strict";
import test from "node:test";
import {openPrivateReviewedAtlas} from "./private-reviewed-atlas.mjs";
function fixture(){
  const hostname="videomeet-ai-staging.onrender.com",origin="https://"+hostname,start=1800000000000,endsAt=start+90000;
  let time=start,onFind=()=>{};
  const seen=[];
  const clusterHostname="example-staging.mongodb.net";
  const fixtureUri=new URL("mongodb+srv://"+clusterHostname+"/videomeet_ai_staging");
  fixtureUri.username="fictional";
  fixtureUri.password="fixture";
  const env={RENDER:"true",RENDER_SERVICE_ID:"srv-dch86dmc6qcc73bsbqd0",RENDER_EXTERNAL_URL:origin,
    RENDER_EXTERNAL_HOSTNAME:hostname,VIDEOMEET_PRIVATE_REVIEWED_ATLAS:"1",
    VIDEOMEET_PRIVATE_REVIEWED_ATLAS_URI:fixtureUri.href};
  const approvedAtlas={serviceId:env.RENDER_SERVICE_ID,database:"videomeet_ai_staging",
    collection:"fictional_reviewed_speech_v1",clusterHostname,verifiedAt:start-2000,expiresAt:endsAt,
    exactCollectionOnly:true,temporaryFictionalDataOnly:true};
  class Client {
    db(name){seen.push(name);return {collection:table=>{seen.push(table);return {
      listIndexes:()=>({toArray:async()=>[{name:"reviewed_speech_expiry_v1",key:{purgeAt:1},expireAfterSeconds:0}]}),
      findOne(filter){seen.push(filter);return null;},
      find(filter,options){seen.push({filter,options});return {toArray:async()=>{onFind();return [{_id:"fixture"}];}};},
      insertOne(doc){seen.push(doc);return {};},
      replaceOne(filter,doc){seen.push(filter,doc);return {modifiedCount:1};},
    };}};}
    async close(){seen.push("closed");}
  }
  return {env,approvedAtlas,endsAt,Client,now:()=>time,seen,expire:()=>{time=endsAt;},duringFind:f=>{onFind=f;}};
}
test("isolated Atlas wrapper refuses production, broader permissions and absent TTL proof",async()=>{
  const f=fixture();
  await assert.rejects(openPrivateReviewedAtlas({...f,env:{...f.env,
    VIDEOMEET_PRIVATE_REVIEWED_ATLAS_URI:f.env.VIDEOMEET_PRIVATE_REVIEWED_ATLAS_URI.replace("videomeet_ai_staging","videomeet_public")}}),/not ready/);
  await assert.rejects(openPrivateReviewedAtlas({...f,approvedAtlas:{...f.approvedAtlas,exactCollectionOnly:false}}),/not ready/);
  class NoIndex extends f.Client {db(){return {collection:()=>({listIndexes:()=>({toArray:async()=>[]})})};}}
  await assert.rejects(openPrivateReviewedAtlas({...f,Client:NoIndex}),/not ready/);
});
test("preserves trusted call cutoff in the same database write and hides rows after the stage window",async()=>{
  const f=fixture(),opened=await openPrivateReviewedAtlas(f);
  assert.deepEqual(f.seen.slice(0,2),["videomeet_ai_staging","fictional_reviewed_speech_v1"]);
  const callGuard={$lt:[{$toLong:"$$NOW"},f.endsAt-5000]};
  const result=await opened.collection.replaceOne({_id:"fixture",version:1,$expr:callGuard},{_id:"fixture",version:2});
  assert.equal(result.modifiedCount,1);
  assert.deepEqual(f.seen[2].$expr,{$and:[{$lt:[{$toLong:"$$NOW"},f.endsAt]},callGuard]});
  assert.equal(f.seen[3].purgeAt.toISOString(),new Date(f.endsAt).toISOString());
  f.expire();
  assert.deepEqual(await opened.collection.replaceOne({},{}),{modifiedCount:0});
  assert.equal(await opened.collection.findOne({}),null);
  await opened.close();
  assert.equal(f.seen.at(-1),"closed");
});


test("bounded retained discovery uses the same private storage expiry before and after reads",async()=>{
 const f=fixture(), opened=await openPrivateReviewedAtlas(f);
 const params={tenantId:"fictional",roster:"guest"};
 assert.throws(()=>opened.collection.find(params,{limit:7}),/not ready/);
 const projection={roomId:1};
 assert.deepEqual(await opened.collection.find(params,{limit:6,projection}).toArray(),[{_id:"fixture"}]);
 assert.deepEqual(f.seen.at(-1).filter.purgeAt,{$gt:new Date(f.now())});
 assert.equal(f.seen.at(-1).options.limit,6);
 assert.equal(f.seen.at(-1).options.maxTimeMS,1500);
 f.duringFind(f.expire);
 assert.deepEqual(await opened.collection.find(params,{limit:6,projection}).toArray(),[]);
 const previous=f.seen.length;
 assert.deepEqual(await opened.collection.find(params,{limit:6,projection}).toArray(),[]);
 assert.equal(f.seen.length,previous);
 await opened.close();
});
