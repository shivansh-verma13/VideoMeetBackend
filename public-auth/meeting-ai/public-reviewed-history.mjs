import {createHash} from "node:crypto";
const id=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const revisionOk=v=>Number.isSafeInteger(v)&&v>=1&&v<=80;
const stamp=v=>Number.isSafeInteger(v)&&v>0;
const DAY=86400000, key=(tenant,room)=>JSON.stringify([tenant,room]);
const fields={tenantId:1,roomId:1,epoch:1,revision:1,ownerId:1,participantIds:1,expiresAt:1,state:1};
const ref=({tenantId,roomId,epoch,revision,expiresAt})=>({tenantId,roomId,epoch,revision,expiresAt});
const pair=(xs,a)=>Array.isArray(xs)&&xs.length===2&&new Set(xs).size===2&&xs.every(id)&&xs.includes(a);
const readOpts={maxTimeMS:2000,readPreference:"primary"};
const writeOpts={writeConcern:{w:"majority",wtimeoutMS:2000}};

export function createPublicReviewedHistory({enabled=false,collection,tenantId="public-videomeet",now=Date.now,retentionMs=DAY,
  insertReviewedRow=row=>collection.insertOne(row,writeOpts),revokeRow=(filter,update)=>collection.updateOne(filter,update,writeOpts)}={}){
  if(enabled!==true)return null;
  if(!id(tenantId)||typeof now!=="function"||typeof insertReviewedRow!=="function"||!Number.isSafeInteger(retentionMs)||retentionMs<1||retentionMs>DAY||
      !["findOne","find","insertOne","updateOne","createIndex"].every(name=>typeof collection?.[name]==="function"))
    throw TypeError("Public reviewed history is not ready");
  const actorOk=a=>a?.tenantId===tenantId&&id(a.accountId);
  const where=(actor,clock)=>({tenantId,participantIds:actor.accountId,state:"retained",expiresAt:{$gt:clock}});
  const allowed=(row,actor)=>row?.tenantId===tenantId&&row.state==="retained"&&id(row.roomId)&&id(row.epoch)&&
    revisionOk(row.revision)&&pair(row.participantIds,actor.accountId)&&stamp(row.expiresAt)&&row.expiresAt>now();
  async function ensureIndexes(){
    await collection.createIndex({purgeAt:1},{name:"public_reviewed_history_expiry_v1",expireAfterSeconds:0});
    await collection.createIndex({tenantId:1,participantIds:1,state:1,closedAt:-1,_id:1},{name:"public_reviewed_history_discovery_v1"});
  }
  // Only the signaling process can construct this receipt. Never pass HTTP JSON here.
  async function persistClosed(receipt){
    const clock=now();
    if(!receipt||!stamp(clock)||receipt.tenantId!==tenantId||!id(receipt.roomId)||!id(receipt.epoch)||
      !revisionOk(receipt.revision)||!id(receipt.ownerId)||!stamp(receipt.closedAt)||
      receipt.closedAt>clock||receipt.closedAt+retentionMs<=clock||!pair(receipt.participantIds,receipt.ownerId)||
      !Array.isArray(receipt.approvals)||!pair(receipt.approvals.map(g=>g?.accountId),receipt.ownerId)||
      receipt.approvals.some(a=>a.epoch!==receipt.epoch||a.revision!==receipt.revision||!receipt.participantIds.includes(a.accountId))||
      !Array.isArray(receipt.segments)||!receipt.segments.length||receipt.segments.length>receipt.revision)return null;
    const segments=[],seen=new Set();
    for(const {segmentId,speakerId,text} of receipt.segments.map(s=>s??{})){
      if(!id(segmentId)||seen.has(segmentId)||!receipt.participantIds.includes(speakerId)||
        typeof text!=="string"||!text.trim()||text.length>1000)return null;
      seen.add(segmentId);segments.push({segmentId,speakerId,text:text.trim()});
    }
    const {roomId,epoch,revision,ownerId,closedAt}=receipt;
    const expiresAt=closedAt+retentionMs;
    const row={_id:key(tenantId,roomId),tenantId,roomId,epoch,revision,ownerId,closedAt,
      participantIds:[...receipt.participantIds].sort(),expiresAt,purgeAt:new Date(expiresAt),state:"retained",segments};
    row.receiptDigest=createHash("sha256").update(JSON.stringify(row)).digest("hex");
    try{
      const result=await insertReviewedRow(row);
      return result?.acknowledged&&expiresAt>now()?ref(row):null;
    }catch(error){
      if(error?.code!==11000)throw Error("Public reviewed history unavailable");
      const old=await collection.findOne({_id:row._id,tenantId,epoch,revision,state:"retained",
        receiptDigest:row.receiptDigest,expiresAt:{$gt:now()}},{...readOpts,projection:fields});
      return allowed(old,{accountId:ownerId})?ref(old):null;
    }
  }
  async function locateRecentReviewedMeetings(actor,limit=6){
    if(!actorOk(actor)||!stamp(now())||!Number.isSafeInteger(limit)||limit<1)return [];
    const max=Math.min(limit,6);
    const rows=await collection.find(where(actor,now()),{...readOpts,projection:fields,sort:{closedAt:-1,_id:1},limit:max}).toArray();
    return rows.slice(0,max).filter(row=>allowed(row,actor)).map(ref);
  }
  async function read(actor,scope,ownerOnly){
    if(!actorOk(actor)||!id(scope?.roomId)||!id(scope.epoch)||!revisionOk(scope.revision)||!stamp(now()))return null;
    const row=await collection.findOne({...where(actor,now()),_id:key(tenantId,scope.roomId),
      roomId:scope.roomId,epoch:scope.epoch,revision:scope.revision,
      ...(ownerOnly&&{ownerId:actor.accountId})},{...readOpts,projection:{...fields,segments:1}});
    if(!allowed(row,actor)||row.roomId!==scope.roomId||row.epoch!==scope.epoch||
       row.revision!==scope.revision||(ownerOnly&&row.ownerId!==actor.accountId)||
       !Array.isArray(row.segments)||row.segments.length>row.revision)return null;
    const segments=row.segments.filter(s=>id(s?.segmentId)&&row.participantIds.includes(s.speakerId)&&
      typeof s.text==="string"&&s.text.trim()&&s.text.length<=1000).map(({segmentId,speakerId,text})=>({segmentId,speakerId,text}));
    return segments.length?{...ref(row),segments}:null;
  }
  async function revoke(actor,scope){
    if(!actorOk(actor)||!id(scope?.roomId)||!id(scope.epoch)||!stamp(now()))return false;
    const result=await revokeRow({tenantId,participantIds:actor.accountId,
      _id:key(tenantId,scope.roomId),roomId:scope.roomId,epoch:scope.epoch,expiresAt:{$gt:now()}},
      {$set:{state:"revoked"},$unset:{segments:"",receiptDigest:"",ownerId:""}});
    // Tombstone keeps the original expiry and prevents retries resurrecting text.
    return result?.acknowledged===true&&result.matchedCount===1;
  }
  return Object.freeze({ensureIndexes,persistClosed,locateRecentReviewedMeetings,
    readFinalizedSpeech:(actor,scope)=>read(actor,scope,false),readOwnerFinalizedSpeech:(actor,scope)=>read(actor,scope,true),revoke});
}
