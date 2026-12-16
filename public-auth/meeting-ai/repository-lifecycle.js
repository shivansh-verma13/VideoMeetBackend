import {createStagedHybridRetrieval} from "./staged-hybrid-retrieval.mjs";
import {createCitedAnswerComposer} from "./cited-answer-composer.mjs";
import {randomUUID} from "node:crypto";
import {scopedTranscriptStore} from "./scoped-transcript-store.mjs";
import {openTranscriptCollection} from "./transcript-sqlite.js";
import {createLifecycle} from "./lifecycle.cjs";

// Dedicated fictional repository. Consent for an active room is never inherited
// from a previous process. Prior-owner fixtures retain independent consent.
export function createRepositoryLifecycle(fixture,dbPath,{rank,vectorAdapter,fictionalNotesExporter}={}){
 const lifecycle=createLifecycle({...fixture,enabled:true,rank});
 const collection=openTranscriptCollection(dbPath);
 const repository=scopedTranscriptStore(collection);
 const tenantId=randomUUID();
 let current=null,prior=null,exportable=null,chain=Promise.resolve();
 const principal=accountId=>({tenantId,accountId});
 const scoped=async(record,participants)=>{
  const meetingId=record.segments[0]?.meetingId;
  if(!meetingId||record.segments.some(s=>s.meetingId!==meetingId))throw Error("fixture_required");
  const generation=await repository.begin({tenantId,meetingId,participants});
  if(!generation)throw Error("scope_failed");
  const ref={meetingId,generation,revision:record.revision};
  try {
   if(!await repository.publish({...ref,tenantId,segments:record.segments.map((s,i)=>({
     segmentId:s.segmentId,text:s.text,startMs:i*1000,endMs:(i+1)*1000
   }))}))throw Error("publish_failed");
   return ref;
  } catch(e) {await repository.revoke({...ref,tenantId});throw e;}
 };
 const revoke=ref=>ref?repository.revoke({...ref,tenantId}):null;
 async function operation(actor,action,arg){
  if(action==="consent"){
   const result=lifecycle.consent(actor,arg);
   if(arg===false){exportable=null;await revoke(current);current=null;}
   return result;
  }
  if(action==="start"){
   lifecycle.start(actor);
   current=await scoped(fixture.current,fixture.participants);
   return;
  }
  if(action==="before"){
   const available=fixture.prior?.consent==="granted"&&fixture.prior.ownerId===actor&&actor===fixture.ownerId;
   if(available&&!prior)prior=await scoped(fixture.prior,[fixture.ownerId]);
   return lifecycle.before(actor,arg,prior&&await repository.snapshot(principal(actor),prior)||[]);
  }
  if(action==="answer"){
   const rows=current&&await repository.snapshot(principal(actor),current);
   if(!rows)throw Error("consent_required");
   const scope={...current};
   // Reuse the fixture's visible-segment gate; unrevealed transcript rows never
   // make it into the bot's candidate list. This route cannot save or send.
   const allowedIds=new Set(lifecycle.visibleDuring(actor,rows).map(row=>row.segmentId));
   const matches=lifecycle.during(actor,arg,rows);
   const resolver=(p,ref)=>allowedIds.has(ref.segmentId)?repository.cite(p,ref):null;
   const retrieve=createStagedHybridRetrieval({
    lexical:async()=>matches.map(({source},i)=>({
     score:1/(i+1),ref:{type:"meetingSegment",...scope,segmentId:source.segmentId}
    })),
    maySearch:async(p,meetingId)=>meetingId===scope.meetingId &&
      (await repository.snapshot(p,scope))!==null,
    resolveEvidence:resolver,
    vectorEnabled:!!vectorAdapter,
    embedLocal:vectorAdapter?.embedLocal,
    vector:vectorAdapter && ((p,request)=>vectorAdapter.search(p,{...request,scope,allowedSegmentIds:[...allowedIds]})),
   }).retrieve;
   const composer=createCitedAnswerComposer({retrieve,resolveEvidence:resolver});
   return composer.answer(principal(actor),{meetingIds:[scope.meetingId],question:arg});
  }
  if(action==="notes-export"){
   if(actor!==fixture.ownerId)throw Error("not_owner");
   if(!exportable||exportable.proposalId!==arg.proposalId)throw Error("explicit_approval_required");
   if(!current||exportable.revision!==current.revision||!await repository.snapshot(principal(actor),current)){
    throw Error("consent_required");
   }
   for(const source of exportable.sources){
    if(source.meetingId!==current.meetingId||
       !await repository.cite(principal(actor),{type:"meetingSegment",...current,segmentId:source.segmentId}))throw Error("consent_required");
   }
   // The signed-in request supplied neither draft text nor either account ID.
   return fictionalNotesExporter({userId:actor,proposal:structuredClone(exportable)});
  }
  if(["during","draft","approve"].includes(action)){
   const rows=current&&await repository.snapshot(principal(actor),current);
   if(!rows&&action==="approve")throw Error("consent_required");
   const result=lifecycle[action](actor,arg,rows||[]);
   if(action==="approve"&&fictionalNotesExporter&&result?.status==="approved_for_preview"&&result.saved===false){
    exportable=structuredClone(result.proposal);
   }
   return result;
  }
  return lifecycle[action](actor,arg);
 }
 return {
  invoke(actor,action,arg){
   const result=chain.then(()=>operation(actor,action,arg));
   chain=result.catch(()=>{});
   return result;
  },
  async close(){
   await chain;
   try {await revoke(current);await revoke(prior);}
   finally {collection.close();}
  }
 };
}
