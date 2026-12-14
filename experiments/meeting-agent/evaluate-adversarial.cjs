// Independently constructed stress fixtures; run node experiments/meeting-agent/evaluate-adversarial.cjs.
// BM25 MRR/nDCG@3 .800/.800 vs pairwise .600/.652: retain BM25 as reference, not pairwise by default.
// The paraphrase miss is expected; exact-term candidates cannot recover zero-overlap sources.
// BM25 uses the same exact-term, already-authorized corpus as pairwise search.
const {train,search,followUp}=require('./retrieval.cjs');
const words=x=>x.toLowerCase().match(/[a-z0-9]+/g)||[];
function bm25(q, docs) {
 const tokens=docs.map(d=>words(d.text)), terms=[...new Set(words(q))];
 const avg=tokens.reduce((a,t)=>a+t.length,0)/Math.max(docs.length,1)||1;
 const idf=terms.map(w=>{const df=tokens.filter(t=>t.includes(w)).length;return Math.log(1+(docs.length-df+.5)/(df+.5));});
 return docs.map((s,i)=>({source:s,score:terms.reduce((n,w,j)=>{
   const tf=tokens[i].filter(t=>t===w).length;
   return n+idf[j]*(tf*2.2)/(tf+1.2*(.25+.75*tokens[i].length/avg));
 },0)})).filter(x=>x.score>0).sort((a,b)=>b.score-a.score||a.source.meetingId.localeCompare(b.source.meetingId)||a.source.segmentId.localeCompare(b.source.segmentId));
}
const caseOf=(meetingId,q,lines,relevant)=>({q,relevant,segments:lines.map((text,i)=>({text,meetingId,segmentId:String(i+1)}))});
const trainCases=[
 caseOf('train-iris','iris budget',['The iris budget spreadsheet is blank.','Action: finalize the iris budget on Friday.'],'2'),
 caseOf('train-station','station capacity',['Station capacity was listed on the agenda.','We decided to confirm the station capacity tomorrow.'],'2'),
 caseOf('train-book','coffee supply',['Coffee supply is proceeding.','Action: ask about coffee supply levels next week.'],'2')];
const held=[
 caseOf('hold-saffron','saffron stock',['Saffron stock appeared on the agenda, along with several unrelated things.','Action: count the saffron stock today.'],'2'),
 caseOf('hold-museum','book museum tour',['Reserve a gallery visit on Tuesday.','The agenda topic book museum tour was removed.'],'1'),
 caseOf('hold-train','rail timetable',['Action: do not publish the rail timetable yet.','Send the rail timetable to operations only.'],'2'),
 caseOf('hold-acorn','acorn shipment',['Action: confirm the acorn shipment address.','Acorn shipment was mentioned twice but no address appeared.'],'1'),
 caseOf('hold-studio','studio lights',['Studio lights were repaired.','Action: never order new studio lights.'],'1')];
const weights=train(trainCases), docs=held.flatMap(c=>c.segments);
const metrics=run=>held.map(h=>{const rank=run(h.q,docs).findIndex(x=>x.source.meetingId===h.segments[0].meetingId&&x.source.segmentId===h.relevant)+1;return {meeting:h.segments[0].meetingId,rank:rank||null};});
const score=r=>({mrr:r.reduce((a,x)=>a+(x.rank?1/x.rank:0),0)/r.length,ndcg3:r.reduce((a,x)=>a+(x.rank&&x.rank<=3?1/Math.log2(x.rank+1):0),0)/r.length,details:r});
for(const h of held.filter(x=>['hold-train','hold-studio'].includes(x.segments[0].meetingId))){
 if(followUp({query:h.q,segments:h.segments,weights,proposalId:'test'}).status!=='insufficient_evidence')throw Error('negated action proposed');
}
console.log(JSON.stringify({bm25:score(metrics(bm25)),pairwise:score(metrics((q,d)=>search(q,d,weights)))},null,2));
