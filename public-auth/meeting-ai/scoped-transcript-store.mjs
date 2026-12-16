import {randomUUID} from "node:crypto";
const id=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const scopeKey=(tenantId,meetingId)=>JSON.stringify([tenantId,meetingId]);
const words=s=>new Set(s.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)??[]);
const capability=(principal,meetingId)=>principal?.tenantId&&id(principal.tenantId)&&id(principal.accountId)&&id(meetingId);
const allowed=(doc,principal)=>!!doc?.enabled&&doc.participants.includes(principal.accountId);

// This repository accepts only server-established principals. Derive those from an authenticated
// account and authoritative membership, never from request JSON. begin/revoke/publish are internal
// capability methods; do not expose them as public routes. Use a dedicated Mongo collection.
export function scopedTranscriptStore(collection) {
  const get=(tenantId,meetingId)=>collection.findOne({_id:scopeKey(tenantId,meetingId)});
  async function begin({tenantId,meetingId,participants}) {
    if(!id(tenantId)||!id(meetingId)||!Array.isArray(participants)||participants.length<1||participants.length>30||!participants.every(id))throw Error("Invalid transcript scope");
    const generation=randomUUID(),_id=scopeKey(tenantId,meetingId);
    try {
      await collection.insertOne({_id,tenantId,meetingId,participants:[...new Set(participants)],enabled:true,generation,revision:-1,segments:[]});
    }catch(error){if(error?.code===11000)return null;throw error;}
    return generation;
  }
  async function revoke({tenantId,meetingId,generation}) {
    if(!id(tenantId)||!id(meetingId)||!id(generation))return false;
    const result=await collection.updateOne({_id:scopeKey(tenantId,meetingId),generation,enabled:true},{$set:{enabled:false,segments:[],participants:[]}});
    return result.modifiedCount===1;
  }
  async function publish({tenantId,meetingId,generation,revision,segments}) {
    if(!id(tenantId)||!id(meetingId)||!id(generation)||!Number.isSafeInteger(revision)||revision<0||!Array.isArray(segments)||segments.length>100)throw Error("Invalid transcript revision");
    const seen=new Set();
    const normalized=segments.map(row=>{
      const {segmentId,startMs,endMs,text}=row??{};
      if(!id(segmentId)||seen.has(segmentId)||!Number.isSafeInteger(startMs)||startMs<0||!Number.isSafeInteger(endMs)||endMs<startMs||typeof text!=="string"||!text.trim()||text.length>1000)throw Error("Invalid transcript segment");
      seen.add(segmentId);
      return{segmentId,startMs,endMs,text};
    });
    const result=await collection.updateOne({_id:scopeKey(tenantId,meetingId),generation,enabled:true,revision:{$lt:revision}},{$set:{revision,segments:normalized}});
    return result.modifiedCount===1;
  }
  async function search(principal,{meetingIds,query}) {
    if(!Array.isArray(meetingIds)||meetingIds.length>10||!meetingIds.every(meetingId=>capability(principal,meetingId))||typeof query!=="string"||query.length>300)throw Error("Invalid search scope");
    const tokens=words(query);
    if(!tokens.size)return [];
    const ranked=[];
    for(const meetingId of new Set(meetingIds)){
      const doc=await get(principal.tenantId,meetingId);
      if(!allowed(doc,principal))continue;
      for(const segment of doc.segments){
        const terms=words(segment.text);
        const score=[...tokens].filter(token=>terms.has(token)).length;
        if(score)ranked.push({score,ref:{type:"meetingSegment",meetingId,generation:doc.generation,revision:doc.revision,segmentId:segment.segmentId}});
      }
    }
    ranked.sort((a,b)=>b.score-a.score || a.ref.meetingId.localeCompare(b.ref.meetingId) || a.ref.segmentId.localeCompare(b.ref.segmentId));
    const result=[];
    // Resolve again before returning exact text; stale IDs, deletions and revocation fail closed.
    for(const hit of ranked.slice(0,10)){
      const segment=await cite(principal,hit.ref);
      if(segment)result.push({...hit,segment});
      if(result.length===5)break;
    }
    return result;
  }
  async function cite(principal,ref) {
    if(ref?.type!=="meetingSegment"||!capability(principal,ref.meetingId)||!id(ref.segmentId)||!id(ref.generation)||!Number.isSafeInteger(ref.revision))return null;
    const doc=await get(principal.tenantId,ref.meetingId);
    if(!allowed(doc,principal)||doc.generation!==ref.generation||doc.revision!==ref.revision)return null;
    const segment=doc.segments.find(s=>s.segmentId===ref.segmentId);
    return segment?{...segment}:null;
  }
  async function snapshot(principal,ref) {
    if(!capability(principal,ref?.meetingId)||!id(ref.generation)||!Number.isSafeInteger(ref.revision))return null;
    const doc=await get(principal.tenantId,ref.meetingId);
    if(!allowed(doc,principal)||doc.generation!==ref.generation||doc.revision!==ref.revision)return null;
    return doc.segments.map(s=>({meetingId:doc.meetingId,segmentId:s.segmentId,text:s.text}));
  }
  return {begin,publish,revoke,search,cite,snapshot};
}
