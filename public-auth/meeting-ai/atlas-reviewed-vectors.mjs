import {createHash,randomUUID} from "node:crypto";

export const atlasIndexName="public_reviewed_sentence_v1";
export const atlasDefinition={fields:[
  {type:"vector",path:"embedding",numDimensions:64,similarity:"cosine"},
  ...["tenantId","participantIds","roomId","epoch","revision","expiresAt"].map(path=>({type:"filter",path}))
]};
const validId=x=>typeof x==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const vectorOk=v=>Array.isArray(v)&&v.length===64&&v.every(Number.isFinite)&&v.some(x=>x!==0);
const rowKey=(tenant,room,epoch,segment)=>createHash("sha256")
  .update(JSON.stringify([tenant,room,epoch,segment])).digest("hex");

// Only mutually approved retained receipts enter this collection. Search hits
// carry references only. The answer composer re-reads the authoritative history.
export function createAtlasReviewedVectors({collection,historyCollection,semantic,transaction,now=Date.now}){
  if(semantic?.dimension!==64||typeof semantic.embed!=="function"||typeof transaction!=="function")
    throw TypeError("A pinned sentence encoder and transaction adapter are required");
  function rows(receipt){
    if(receipt?.tenantId!=="public-videomeet"||!validId(receipt.roomId)||!validId(receipt.epoch)||
      !Number.isSafeInteger(receipt.revision)||!Number.isSafeInteger(receipt.expiresAt)||
      !Array.isArray(receipt.participantIds)||receipt.participantIds.length!==2||
      !receipt.participantIds.every(validId)||!Array.isArray(receipt.segments))throw Error("Invalid retained receipt");
    return receipt.segments.flatMap(({segmentId,text})=>{
      if(!validId(segmentId)||typeof text!=="string"||!text.trim()||text.length>1000)return [];
      const embedding=semantic.embed(text);
      if(!vectorOk(embedding))return [];
      return [{_id:rowKey(receipt.tenantId,receipt.roomId,receipt.epoch,segmentId),
        tenantId:receipt.tenantId,participantIds:receipt.participantIds,roomId:receipt.roomId,
        epoch:receipt.epoch,revision:receipt.revision,segmentId,expiresAt:receipt.expiresAt,
        purgeAt:new Date(receipt.expiresAt),embedding}];
    });
  }
  async function write(receipt,opts){
    const docs=rows(receipt);
    if(docs.length)await collection.bulkWrite(docs.map(doc=>({replaceOne:{filter:{_id:doc._id},
      replacement:doc,upsert:true}})),opts);
  }
  async function remove(filter,opts){await collection.deleteMany(filter,opts);}
  async function ensure(){
    await collection.createIndex({purgeAt:1},{name:"reviewed_vector_expiry_v1",expireAfterSeconds:0});
    await collection.createIndex({tenantId:1,participantIds:1},{name:"reviewed_vector_cleanup_v1"});
    const indexes=await collection.listSearchIndexes(atlasIndexName).toArray();
    if(!indexes.length)await collection.createSearchIndex({name:atlasIndexName,type:"vectorSearch",definition:atlasDefinition});
    // Backfill only retained, unexpired receipts. Touching the source in the
    // transaction serializes with revocation and account deletion.
    const cursor=historyCollection.find({tenantId:"public-videomeet",state:"retained",expiresAt:{$gt:now()},vectorVersion:{$ne:1}});
    for await(const candidate of cursor){
      await transaction(async opts=>{
        const filter={_id:candidate._id,tenantId:"public-videomeet",state:"retained",
          epoch:candidate.epoch,revision:candidate.revision,expiresAt:{$gt:now()}};
        const touched=await historyCollection.updateOne(filter,{$set:{vectorVersion:1}},opts);
        if(touched.matchedCount)await write(candidate,opts);
      });
    }
  }
  let checkedUntil=0,lastStatus="unavailable";
  async function status(){
    if(checkedUntil>now())return lastStatus;
    const [index]=await collection.listSearchIndexes(atlasIndexName).toArray();
    lastStatus=index?.queryable===true&&index.status==="READY"?"ready":
      ["BUILDING","PENDING","FAILED","STALE","DELETING"].includes(index?.status)
      ? index.status.toLowerCase() : "unavailable";
    checkedUntil=now()+10000;
    return lastStatus;
  }
  async function ready(){return await status()==="ready";}
  async function vectorSearch(actor,scopes,vector){
    const filter={$and:[{tenantId:actor.tenantId},{participantIds:actor.accountId},{expiresAt:{$gt:now()}},
      {$or:scopes.map(({roomId,epoch,revision})=>({roomId,epoch,revision}))}]};
    return collection.aggregate([{$vectorSearch:{index:atlasIndexName,path:"embedding",
      queryVector:vector,numCandidates:200,limit:10,filter}},
      {$project:{_id:0,roomId:1,epoch:1,revision:1,segmentId:1,score:{$meta:"vectorSearchScore"}}}
    ],{maxTimeMS:2500}).toArray();
  }
  let probeState="pending",probeStarted=false;
  function startProbe(){
    if(probeStarted)return;
    probeStarted=true;
    // Isolated synthetic tenant, inaccessible to public queries. TTL also
    // removes the probe if the process exits before the finally block.
    void (async()=>{
      const token=randomUUID(),tenantId="videomeet-index-probe";
      const scope={roomId:token,epoch:token,revision:1};
      const embedding=semantic.embed("Synthetic index verification.");
      try{
        if(!vectorOk(embedding))throw Error("Invalid probe vector");
        await collection.insertOne({_id:token,tenantId,participantIds:[token],...scope,
          segmentId:token,embedding,expiresAt:now()+300000,purgeAt:new Date(now()+300000)});
        for(let attempt=0;attempt<24;attempt++){
          if(await ready()){
            const hits=await vectorSearch({tenantId,accountId:token},[scope],embedding);
            if(hits.some(hit=>hit.segmentId===token)){probeState="passed";return;}
          }
          await new Promise(resolve=>setTimeout(resolve,5000));
        }
        probeState="failed";
      }catch{probeState="failed";}
      finally{try{await collection.deleteOne({_id:token,tenantId});}catch{}}
    })();
  }
  async function search(actor,{scopes,vector}){
    if(actor?.tenantId!=="public-videomeet"||!validId(actor.accountId)||!vectorOk(vector)||
      !Array.isArray(scopes)||!scopes.length||scopes.length>6||!scopes.every(s=>
        validId(s?.roomId)&&validId(s.epoch)&&Number.isSafeInteger(s.revision)))return [];
    if(!await ready())throw Error("Atlas vector index not ready");
    // A previous deployment may have written a receipt during rollout.
    const missing=historyCollection.find({tenantId:actor.tenantId,participantIds:actor.accountId,
      state:"retained",expiresAt:{$gt:now()},vectorVersion:{$ne:1},
      $or:scopes.map(({roomId,epoch,revision})=>({roomId,epoch,revision}))});
    for await(const candidate of missing)await transaction(async opts=>{
      const touched=await historyCollection.updateOne({_id:candidate._id,tenantId:actor.tenantId,
        participantIds:actor.accountId,state:"retained",epoch:candidate.epoch,revision:candidate.revision,
        expiresAt:{$gt:now()},vectorVersion:{$ne:1}},{$set:{vectorVersion:1}},opts);
      if(touched.matchedCount)await write(candidate,opts);
    });
    const results=await vectorSearch(actor,scopes,vector);
    return results.map(r=>({score:r.score,ref:{type:"meetingSegment",meetingId:r.roomId,
      generation:r.epoch,revision:r.revision,segmentId:r.segmentId}}));
  }
  return {ensure,write,remove,search,ready,status,startProbe,probeStatus:()=>probeState};
}
