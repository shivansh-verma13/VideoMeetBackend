// Offline proof of concept; catalog supplied by the application's authorized read layer.
const {searchLocal}=require('./search-local.cjs');
const tokens=s=>Array.from(new Set(s.toLowerCase().match(/[a-z0-9]+/g)||[]));
const features=(q,s)=>{const a=tokens(q),b=tokens(s.text);return [a.filter(t=>b.includes(t)).length/Math.max(a.length,1), +/\b(decided\b|agreed\b|action:)/.test(s.text.toLowerCase()), +s.text.toLowerCase().includes(q.toLowerCase())];};
const dot=(a,b)=>a.reduce((n,x,i)=>n+x*b[i],0);
function train(labeled) {
  const w=[0,0,0];
  for(let e=0;e<150;e++) for(const {q,segments,relevant} of labeled) {
    const match=segments.find(s=>s.segmentId===relevant);
    for(const s of segments.filter(s=>s!==match)){
      const x=features(q,match).map((t,i)=>t-features(q,s)[i]);
      const slope=0.1/(1+Math.exp(dot(w,x)));
      x.forEach((t,i)=>w[i]+=slope*t-0.001*w[i]);
    }
  }
  return w;
}
function search(q,segments,w) {
  if(typeof q!=='string'||!q.trim()) return [];
  return segments.map(s=>({s,f:features(q,s)})).filter(x=>x.f[0]>0)
    .map(({s,f})=>({excerpt:s.text,source:{meetingId:s.meetingId,segmentId:s.segmentId},score:w?dot(w,f):f[0]}))
    .sort((a,b)=>b.score-a.score||a.source.meetingId.localeCompare(b.source.meetingId)||a.source.segmentId.localeCompare(b.source.segmentId));
}
const canonical=s=>tokens(s).sort().join(' ');
function followUp({query,segments,weights,knownTasks=[],proposalId,rank=searchLocal}){
  if(typeof proposalId!=='string'||!proposalId)throw Error('proposalId required');
  const results=weights?search(query,segments,weights):rank(query,segments);
  const hit=results.find(h=>/^Action:/i.test(h.excerpt));
  if(!hit)return {status:'insufficient_evidence'};
  const body=hit.excerpt.replace(/^Action:\s*/i,'').trim();
  if(!body||/^(?:do not|don't|never|cancel|skip|hold off|hold on)\b/i.test(body))return {status:'insufficient_evidence'};
  if(knownTasks.some(t=>canonical(t)===canonical(body)))return {status:'duplicate',source:hit.source};
  return {status:'proposed',proposal:{proposalId,title:'Meeting follow-up',body,sources:[hit.source]}};
}
// Approval store and writer are trusted server-side adapters, never user-supplied claims.
// The writer must implement owner+proposal ID idempotency (Track 5).
async function saveApproved({ownerId,proposalId,approvalStore,writer}){
  if(!ownerId||!proposalId)throw Error('owner and proposal required');
  const approved=await approvalStore.getApproved(ownerId,proposalId);
  if(!approved||approved.ownerId!==ownerId||approved.proposal?.proposalId!==proposalId)throw Error('approval required');
  return writer.create(ownerId,approved.proposal,{idempotencyKey:proposalId});
}
module.exports={train,search,searchLocal,followUp,saveApproved};
