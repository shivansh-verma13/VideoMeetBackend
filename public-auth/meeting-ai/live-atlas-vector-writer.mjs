import {createConsentLedger} from "./consent-ledger.mjs";
import {liveTranscriptVectorIndex} from "./live-atlas-transcript-candidates.mjs";

const id=x=>typeof x==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const maxLiveMs=10*60*1000;
export const liveVectorTtlIndex={key:{expiresAt:1},name:"live_vector_expires",expireAfterSeconds:0};

export function createLiveAtlasVectorWriter({
  client, consentCollection, vectors, embedLocal, dimensions, modelVersion, now=Date.now,
}={}) {
  liveTranscriptVectorIndex(dimensions);
  if(!id(modelVersion)||consentCollection===vectors||
     [client?.startSession,consentCollection?.findOne,consentCollection?.replaceOne,
      consentCollection?.insertOne,vectors?.deleteMany,vectors?.bulkWrite,embedLocal,now]
       .some(fn=>typeof fn!=="function")) throw TypeError("Invalid live vector writer");
  const time=()=>{
    const value=now();
    if(!Number.isSafeInteger(value)||value<0||value>=8_640_000_000_000_000-maxLiveMs)throw TypeError("Invalid time");
    return value;
  };
  const txn=async run=>{
    const session=client.startSession();
    try{
      return await session.withTransaction(async()=>{
        const collection={
          findOne:filter=>consentCollection.findOne(filter,{session}),
          insertOne:row=>consentCollection.insertOne(row,{session}),
          replaceOne:(filter,row)=>consentCollection.replaceOne(filter,row,{session}),
        };
        return run(session,collection,createConsentLedger(collection,{now}));
      },{readConcern:{level:"snapshot"},writeConcern:{w:"majority"}});
    }finally{await session.endSession();}
  };
  const cleanup=(session,tenantId,meetingId,generation)=>vectors.deleteMany({tenantId,meetingId,generation},{session});
  const pk=(tenantId,roomId)=>JSON.stringify([tenantId,roomId]);
  const active=(row,accountId,epoch,revision)=>row?.active===true&&row.epoch===epoch&&
    row.snapshot?.kind==="speech"&&row.snapshot.revision===revision&&Array.isArray(row.roster)&&
    row.roster.length>=2&&row.roster.includes(accountId)&&Array.isArray(row.granted)&&
    row.roster.every(account=>id(account)&&row.granted.includes(account));
  const ledger=createConsentLedger(consentCollection,{now});
  return {
    // The caller supplies an absolute call deadline from trusted signaling.
    // It cannot be minted or extended by a transcript/embedding request.
    async publish(principal,{roomId,epoch,revision,callDeadline}={}){
      const {tenantId,accountId}=principal??{};
      const started=time();
      if(![tenantId,accountId,roomId,epoch].every(id)||!Number.isSafeInteger(revision)||revision<0||
         !Number.isSafeInteger(callDeadline)||callDeadline<=started||callDeadline>started+maxLiveMs)return false;
      const _id=pk(tenantId,roomId);
      const before=await consentCollection.findOne({_id});
      if(!active(before,accountId,epoch,revision))return false;
      const segments=before.snapshot.segments;
      if(!Array.isArray(segments)||!segments.length||segments.length>80||
         new Set(segments.map(row=>row?.segmentId)).size!==segments.length||
         !segments.every(row=>id(row?.segmentId)&&typeof row.text==="string"&&row.text.trim()&&row.text.length<=1000))
        return false;
      const inputs=[];
      for(const {segmentId,text} of segments){
        if(time()>=callDeadline||!await ledger.readRevision({tenantId,accountId},{roomId,epoch,revision}))return false;
        const embedding=await embedLocal(text);
        if(!Array.isArray(embedding)||embedding.length!==dimensions||!embedding.every(Number.isFinite)||
           !embedding.some(x=>x!==0))throw Error("Invalid embedding");
        inputs.push({segmentId,embedding:[...embedding]});
      }
      return txn(async (session,collection)=>{
        const state=await collection.findOne({_id});
        if(!active(state,accountId,epoch,revision)||time()>=callDeadline||
           !Number.isSafeInteger(state.version)||state.version<0||state.version>=Number.MAX_SAFE_INTEGER)return false;
        // An actual ledger write creates a write conflict with a concurrent
        // revoke, new revision, participant change or hang-up. A snapshot read
        // or no-op write alone does not provide that guarantee.
        const lease=await collection.replaceOne({_id,version:state.version},{...state,version:state.version+1});
        if(lease.modifiedCount!==1)throw Error("Consent changed during vector publication");
        const scope={tenantId,meetingId:roomId,generation:epoch};
        await vectors.deleteMany({...scope,revision:{$lt:revision}},{session});
        const operations=inputs.map(({segmentId,embedding})=>{
          const id=JSON.stringify([tenantId,roomId,epoch,revision,modelVersion,segmentId]);
          const row={_id:id,...scope,revision,modelVersion,segmentId,embedding,
            participantIds:[...state.roster],current:true,expiresAt:new Date(callDeadline)};
          // Set-on-insert prevents a retry from extending an existing expiry.
          return {updateOne:{filter:{_id:id},update:{$setOnInsert:row},upsert:true}};
        });
        await vectors.bulkWrite(operations,{session});
        if(time()>=callDeadline)throw Error("Vector deadline reached before commit");
        return true;
      });
    },
    // Replace ordinary live-deactivation calls with these transactional forms
    // when vectors are enabled. Neither method is exposed to browsers directly.
    async withdraw(principal,{roomId,epoch}={}){
      if(![principal?.tenantId,principal?.accountId,roomId,epoch].every(id))return false;
      return txn(async(session,_collection,scoped)=>{
        const ok=await scoped.setConsent(principal,{roomId,epoch,granted:false});
        if(ok)await cleanup(session,principal.tenantId,roomId,epoch);
        return ok;
      });
    },
    async changeRoster(scope){
      if(![scope?.tenantId,scope?.roomId].every(id))throw TypeError("Invalid call scope");
      return txn(async(session,collection,scoped)=>{
        const before=await collection.findOne({_id:pk(scope.tenantId,scope.roomId)});
        const next=await scoped.setRoom(scope);
        const after=await collection.findOne({_id:pk(scope.tenantId,scope.roomId)});
        if(before?.active===true&&(!after?.active||before.epoch!==after.epoch)){
          await cleanup(session,scope.tenantId,scope.roomId,before.epoch);
        }
        return next;
      });
    },
    async finishForRecap(scope){
      if(![scope?.tenantId,scope?.roomId,scope?.epoch].every(id))throw TypeError("Invalid call scope");
      return txn(async(session,collection,scoped)=>{
        const result=await scoped.finishForPostCallRecap(scope);
        const after=await collection.findOne({_id:pk(scope.tenantId,scope.roomId)});
        if(after?.active===false&&after.epoch===scope.epoch)await cleanup(session,scope.tenantId,scope.roomId,scope.epoch);
        return result;
      });
    },
  };
}
