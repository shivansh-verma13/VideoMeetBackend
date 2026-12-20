const id=v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v);
const valid=r=>r?.type==="meetingSegment"&&id(r.meetingId)&&id(r.generation)&&id(r.segmentId)&&Number.isSafeInteger(r.revision)&&r.revision>=0;
const key=r=>JSON.stringify([r.meetingId,r.generation,r.revision,r.segmentId]);

export function createStagedHybridRetrieval({lexical,vector,embedLocal,maySearch,resolveEvidence,dimension=384,vectorEnabled=false,vectorRequired=false}){
 if(![lexical,maySearch,resolveEvidence].every(fn=>typeof fn==="function")||
   (vectorEnabled&&![vector,embedLocal].every(fn=>typeof fn==="function"))||
   !Number.isSafeInteger(dimension)||dimension<1||dimension>8192)throw Error("Hybrid retrieval unavailable");
 return {async retrieve(principal,{meetingIds,query}){
  if(!id(principal?.tenantId)||!id(principal?.accountId)||!Array.isArray(meetingIds)||
    meetingIds.length>10||!meetingIds.every(id)||typeof query!=="string"||!query.trim()||query.length>250)
      throw Error("Invalid retrieval scope");
  const scope={tenantId:principal.tenantId,accountId:principal.accountId};
  const allowed=[];for(const m of new Set(meetingIds))if(await maySearch(scope,m))allowed.push(m);
  if(!allowed.length)return [];
  const lex=await lexical(scope,{meetingIds:[...allowed],query});
  if(!Array.isArray(lex))throw Error("Invalid lexical candidates");
  let vec=[];
  if(vectorEnabled){
   try{
    const embedding=await embedLocal(query);
    if(!Array.isArray(embedding)||embedding.length!==dimension||!embedding.every(Number.isFinite)||!embedding.some(v=>v!==0))throw Error("Invalid embedding");
    const rows=await vector(scope,{meetingIds:[...allowed],vector:embedding});
    if(!Array.isArray(rows))throw Error("Invalid vector candidates");
    vec=rows;
   }catch{if(vectorRequired)throw Error("Scoped vector search unavailable");}
  }
  const fused=new Map();
  for(const [rows,weight] of [[lex,1],[vec,.65]]){
   const seen=new Set();
   for(const [rank,hit] of rows.slice(0,10).entries()){
    const r=hit?.ref;
    if(!valid(r)||!allowed.includes(r.meetingId)||!Number.isFinite(hit.score)||hit.score<=0)continue;
    const k=key(r);if(seen.has(k))continue;seen.add(k);
    const ref={type:"meetingSegment",meetingId:r.meetingId,generation:r.generation,revision:r.revision,segmentId:r.segmentId};
    fused.set(k,{ref,score:(fused.get(k)?.score??0)+weight/(21+rank)});
   }
  }
  const out=[];
  for(const hit of [...fused.values()].sort((a,b)=>b.score-a.score||key(a.ref).localeCompare(key(b.ref)))){
   const exact=await resolveEvidence(scope,hit.ref);
   if(exact?.segmentId===hit.ref.segmentId&&typeof exact.text==="string"&&exact.text.trim())out.push(hit);
   if(out.length===5)break;
  }
  return out;
 }};
}
