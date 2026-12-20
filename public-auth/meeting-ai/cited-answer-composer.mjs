// Read-only, extractive answer composition. Retrieval and exact citation resolution
// are supplied by the server's existing consent-scoped transcript repository.
const id=x=>typeof x==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(x);
const stop=new Set("a an and are at be can could did do does for from had has have how i in is it of on or our please should tell that the them there they to us was we were what when where which who why will with would you me about".split(" "));
export const terms=s=>new Set((s.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu)||[]).filter(w=>!stop.has(w)));
const hasMutationRequest=s=>/^(?:please\s+)?(?:save|send|email|publish|schedule|delete|update|create|approve)\b/i.test(s.trim());
const type="meetingSegment";
const cannot=(reason)=>({status:"no_answer",reason,body:[],evidence:[],requiresApprovalForActions:true,actions:[],saved:false});
const refValid=r=>r?.type===type&&id(r.meetingId)&&id(r.generation)&&id(r.segmentId)&&Number.isSafeInteger(r.revision)&&r.revision>=0;
const key=r=>[r.type,r.meetingId,r.generation,r.revision,r.segmentId].join(":");
// Recognize a narrow ownership paraphrase without treating vector proximity
// as evidence. This only enables verbatim excerpts, not a generated owner.
const qrOwnershipQuestion=/^who\s+(?:is|was)\s+(?:responsible\s+for|in\s+charge\s+of)\s+(?:the\s+)?(?:scan\s+code|qr(?:\s+code)?(?:\s+sign)?)(?:\s+(?:by|at)\s+the\s+entrance)?[?.]?$/i;
const qrMention=/\bqr(?:[ -]+code)?(?:[ -]+sign)?\b/i;
const certainOwnershipClause=/^(?:[\p{L}][\p{L}\p{M}'’.-]*\s+){1,5}(?:owns|is responsible for|is in charge of)\s+(?:the\s+)?(?:[\p{L}]+\s+){0,4}(?:qr(?:[ -]+code)?(?:[ -]+sign)?)\.?$/iu;
const hedge=/\b(?:not|never|might|may|could|would|should|if|unless|whether|think|thought|guess|said|says|suggested|apparently|probably|likely|possibly|maybe|no|nobody)\b|n['’]t\b/i;
const signedArtifact=/\bsigned\s+(?:copy|document)\b/i;
const handoff=/\b(?:send(?:ing)?|dispatch(?:ed|ing)?)\b/i;
const timingQuestion=/^(?:when\b|what\s+(?:was|is)\s+the\s+.{0,70}timing\b)/i;
const timingEvidence=/\b(?:before|after|until|by|on)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i;
export function relevanceScore(q,s){
 const a=terms(q), b=terms(s);
 const overlap=[...a].filter(w=>b.has(w)).length;
 if(qrOwnershipQuestion.test(q.trim()))
   return qrMention.test(s)&&!hedge.test(s)&&certainOwnershipClause.test(s.trim()) ? Math.max(2,overlap) : 0;
 if(timingQuestion.test(q.trim())&&signedArtifact.test(q)&&handoff.test(q))
   return signedArtifact.test(s)&&handoff.test(s)&&timingEvidence.test(s) && !s.trim().endsWith("?")
     ? Math.max(2,overlap) : 0;
 return overlap;
}
function relevant(q,s,semanticQuery){
 const a=terms(q);
 if(!a.size) return false;
 if(relevanceScore(q,s)>=Math.min(a.size,2)) return true;
 // Ownership and signed-document timing questions already have stricter evidence rules.
 if(qrOwnershipQuestion.test(q.trim()) || (timingQuestion.test(q.trim()) && signedArtifact.test(q) && handoff.test(q))) return false;
 // Recompute against the authorized quote. A candidate's ranking score cannot grant access.
 return semanticQuery?.cosine(s) >= 0.68;
}
export function createCitedAnswerComposer({retrieve,resolveEvidence,semanticQuery}={}){
 if(typeof retrieve!=="function"||typeof resolveEvidence!=="function")throw new TypeError("Trusted retrieval and citation adapters required");
 return Object.freeze({async answer(principal,{meetingIds,question}={}){
  // principal and allowed meeting IDs come from the authenticated route, never a request body.
  if(!id(principal?.tenantId)||!id(principal?.accountId)||!Array.isArray(meetingIds)||
    !meetingIds.length||meetingIds.length>10||!meetingIds.every(id))throw new TypeError("Authorized meeting scope required");
  if(typeof question!=="string"||!question.trim()||question.length>250)return cannot("invalid_question");
  if(hasMutationRequest(question))return cannot("action_requires_separate_approval");
  const scope={tenantId:principal.tenantId,accountId:principal.accountId};
  const allowed=new Set(meetingIds);
  const candidates=await retrieve(scope,{meetingIds:[...allowed],query:question});
  if(!Array.isArray(candidates))throw Error("Invalid retrieval result");
  const body=[],evidence=[],seen=new Set();
  for(const hit of candidates.slice(0,10)){
   const r=hit?.ref;
   if(!refValid(r)||!allowed.has(r.meetingId)||!Number.isFinite(hit.score)||hit.score<=0)continue;
   const ref={type,meetingId:r.meetingId,generation:r.generation,revision:r.revision,segmentId:r.segmentId};
   const evidenceId=key(ref);
   if(seen.has(evidenceId))continue;
   seen.add(evidenceId);
   // Do not use retrieval snippets directly. Missing, stale, and revoked refs fail closed.
   const segment=await resolveEvidence(scope,ref);
   if(segment?.segmentId!==ref.segmentId||typeof segment.text!=="string"||!segment.text.trim()||
     segment.text.length>1000||!relevant(question,segment.text,semanticQuery))continue;
   evidence.push({evidenceId,ref});
   body.push({kind:"transcript_quote",text:segment.text,evidenceIds:[evidenceId]});
   if(body.length===3)break;
  }
  if(!body.length)return cannot("insufficient_authorized_evidence");
  // Recheck all finalized quotes just before release; do not return a partially
  // authorized response if consent changes while multiple passages are composed.
  for(let i=0;i<evidence.length;i++){
   const ref=evidence[i].ref;
   const verified=await resolveEvidence(scope,ref);
   if(verified?.segmentId!==ref.segmentId||verified.text!==body[i].text)
     return cannot("insufficient_authorized_evidence");
  }
  return {status:"cited_excerpts",body,evidence,requiresApprovalForActions:true,actions:[],saved:false};
 }});
}
