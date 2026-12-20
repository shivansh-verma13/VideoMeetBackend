import {createCitedAnswerComposer,relevanceScore} from "./cited-answer-composer.mjs";
import {createStagedHybridRetrieval} from "./staged-hybrid-retrieval.mjs";
import {createLocalReviewedVectorIndex} from "./local-reviewed-vector-index.mjs";

const id=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
export const retainedSearchLimit=6;
const abstain=()=>({status:"no_answer",reason:"insufficient_authorized_evidence",body:[],evidence:[],
  requiresApprovalForActions:true,actions:[],saved:false});

export function createRetainedMeetingSearch(ledger,{hybrid,semantic}={}){
  if(typeof ledger?.locateRecentReviewedMeetings!=="function" ||
      typeof ledger?.readFinalizedSpeech!=="function") throw TypeError("Scoped reviewed meeting ledger required");
  if(hybrid && (![hybrid.embedLocal,hybrid.vector].every(f=>typeof f==="function") ||
      !Number.isInteger(hybrid.dimension))) throw TypeError("Reviewed search adapters required");
  return async function answer(principal,question){
    if(!id(principal?.tenantId)||!id(principal?.accountId))return abstain();
    const items=await ledger.locateRecentReviewedMeetings(principal,retainedSearchLimit);
    const scopes=new Map();
    for(const item of items.slice(0,retainedSearchLimit)){
      if(item?.tenantId!==principal.tenantId||!id(item.roomId)||!id(item.epoch)||
          !Number.isSafeInteger(item.revision)||item.revision<0||scopes.has(item.roomId)) continue;
      scopes.set(item.roomId,{roomId:item.roomId,epoch:item.epoch,revision:item.revision});
    }
    if(!scopes.size)return abstain();
    const semanticQuery=semantic?.query(question);
    let retrievalBackend="local",vectorCandidateCount=0;
    const read=(actor,scope)=>ledger.readFinalizedSpeech(actor,scope);
    const resolveEvidence=async(actor,ref)=>{
      const scope=scopes.get(ref.meetingId);
      if(!scope||ref.generation!==scope.epoch||ref.revision!==scope.revision)return null;
      return (await read(actor,scope))?.segments?.find(s=>
        s.segmentId===ref.segmentId && id(s.speakerId));
    };
    const authorizedDocuments=async(actor,meetingIds)=>{
      const refs=meetingIds.map(id=>scopes.get(id)).filter(Boolean);
      const snapshots=await Promise.all(refs.map(scope=>read(actor,scope)));
      return refs.flatMap((scope,i)=>(snapshots[i]?.segments??[]).slice(0,80)
        .filter(s=>id(s.speakerId)&&id(s.segmentId)&&typeof s.text==="string"&&s.text.length<=1000&&s.text.trim())
        .map(s=>({text:s.text,ref:{type:"meetingSegment",meetingId:scope.roomId,
          generation:scope.epoch,revision:scope.revision,segmentId:s.segmentId}})));
    };
    const lexicalCandidates=(documents,query)=>documents.map(({text,ref})=>({score:relevanceScore(query,text),ref}))
        .filter(x=>x.score>0).sort((a,b)=>b.score-a.score).slice(0,10);
    const lexical=async(actor,{meetingIds,query})=>lexicalCandidates(await authorizedDocuments(actor,meetingIds),query);
    const localSearch=async(actor,{meetingIds,query})=>{
      // At most six exact authorized revisions (480 segments) are indexed for
      // this request. There is no cross-request cache or derived database.
      const documents=await authorizedDocuments(actor,meetingIds);
      const lex=lexicalCandidates(documents,query);
      let vector;
      if(ledger.atlas&&semantic?.embed) {
        try {
          const selected=meetingIds.map(id=>scopes.get(id)).filter(Boolean);
          vector=await ledger.atlas.search(actor,{scopes:selected,vector:semantic.embed(query)});
          retrievalBackend="mongodb-atlas";
          vectorCandidateCount=vector.length;
        } catch {
          // Search indexes build asynchronously and may be temporarily unavailable.
          // The same scoped, freshly read documents remain the fallback.
        }
      }
      vector??=semanticQuery ? await semanticQuery.rank(documents) : createLocalReviewedVectorIndex(documents).search(query);
      const fused=new Map();
      for(const [rows,weight] of [[lex,1],[vector,semanticQuery ? 1 : .65]]){
        for(const [rank,hit] of rows.entries()){
          const key=JSON.stringify(hit.ref);
          fused.set(key,{ref:hit.ref,score:(fused.get(key)?.score??0)+weight/(21+rank)});
        }
      }
      return [...fused.values()].sort((a,b)=>b.score-a.score).slice(0,10);
    };
    const retrieve=hybrid?createStagedHybridRetrieval({
      lexical,resolveEvidence,dimension:hybrid.dimension,vectorEnabled:true,vectorRequired:true,
      embedLocal:q=>hybrid.embedLocal(q),
      maySearch:async(actor,id)=>scopes.has(id)&&Boolean(await read(actor,scopes.get(id))),
      // The adapter receives server-selected exact revisions, never a browser-supplied scope.
      vector:(actor,args)=>hybrid.vector(actor,{...args,scopes:args.meetingIds.map(id=>scopes.get(id))}),
    }).retrieve:localSearch;
    const result=await createCitedAnswerComposer({retrieve,resolveEvidence,semanticQuery}).answer(principal,
      {meetingIds:[...scopes.keys()],question});
    return {...result,retrievalBackend,vectorCandidateCount};
  };
}
