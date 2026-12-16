// Experimental: rerank existing authorized lexical results. No access expansion.
// The candidate always runs after the application's authorization and consent checks.
const {train,search}=require('./retrieval.cjs');
const {searchLocal}=require('./search-local.cjs');

function key(source){
  return JSON.stringify([source.meetingId,source.segmentId]);
}
function rankAuthorized(query,segments,weights){
  const baseline=searchLocal(query,segments);
  if(!Array.isArray(weights)||weights.length!==3||weights.some(w=>!Number.isFinite(w))||baseline.length<2)return baseline;
  const scores=new Map(search(query,segments,weights).map(hit=>[key(hit.source),hit.score]));
  // If lexical expansion surfaced a candidate the older model doesn't understand,
  // don't demote it; preserve the baseline rather than extrapolate.
  if(baseline.some(r=>!scores.has(key(r.source))))return baseline;
  return baseline.map((hit,i)=>({hit,i})).sort((a,b)=>
    scores.get(key(b.hit.source))-scores.get(key(a.hit.source))||a.i-b.i
  ).map(row=>row.hit);
}

function scoreSet(dataset, rank){
  let total=0, hits=0, ndcg=0, mrr=0, abstentions=0, falseAnswers=0;
  for(const {q,segments,relevant} of dataset){
    const rows=rank(q,segments);
    if(relevant===null){
      abstentions++;
      if(rows.length)falseAnswers++;
      continue;
    }
    total++;
    const i=rows.findIndex(hit=>hit.source.segmentId===relevant);
    if(i===0)hits++;
    if(i>=0)mrr+=1/(i+1);
    if(i>=0&&i<3)ndcg+=1/Math.log2(i+2);
  }
  if(!total||!abstentions)throw Error('benchmark_requires_answers_and_abstentions');
  return {total,abstentions,falseAnswers,hits,mrr:mrr/total,ndcgAt3:ndcg/total};
}
function grouped(data){
  return new Set(data.flatMap(x=>x.segments.map(s=>s.meetingId)));
}
function evaluateGate({training,holdout}){
  const trainMeetings=grouped(training),holdoutMeetings=grouped(holdout);
  if([...holdoutMeetings].some(id=>trainMeetings.has(id)))throw Error('meeting_group_leakage');
  const weights=train(training.map(a=>{
    if(a.relevant===null||!a.segments.some(x=>x.segmentId===a.relevant))throw Error('invalid_training_label');
    return a;
  }));
  const lexical=scoreSet(holdout,searchLocal);
  const candidate=scoreSet(holdout,(q,ds)=>rankAuthorized(q,ds,weights));
  const better=candidate.mrr>lexical.mrr+0.02&&candidate.ndcgAt3>=lexical.ndcgAt3&&candidate.hits>=lexical.hits;
  const guarded=candidate.falseAnswers===0;
  // A local benchmark can qualify a candidate for review, not enable deployment.
  return {trainingMeetings:trainMeetings.size,holdoutMeetings:holdoutMeetings.size,weights,lexical,candidate,
    decision:better&&guarded?'review_candidate':'keep_lexical',hostedEnabled:false};
}
module.exports={rankAuthorized,evaluateGate};
