const {searchLocal}=require('./search-local.cjs');
const {followUp}=require('./retrieval.cjs');
const doc=(meetingId,segmentId,text)=>({meetingId,segmentId,text});
const corpus=[
 doc('greenhouse','01','Schedule a gallery visit for the youth group on Friday.'),
 doc('greenhouse','02','Read the annual museum membership brochure.'),
 doc('board','01','Validate funding before the October vote.'),
 doc('board','02','The draft personnel plan is ready.'),
 doc('weaving','01','Please forward the file to the volunteers.'),
 doc('weaving','02','The attachment failed to open on the older laptop.'),
 doc('glider','01','The captain said to scrap the meeting.'),
 doc('glider','02','The session attendee list is in the appendix.'),
 doc('garden','01','Water the south roses on Friday.'),
 doc('iron','01','Action: do not send the attachment to suppliers until legal clears it.'),
 doc('indigo','01','Action: verify funding with the treasurer before noon.')];
// Labels describe the desired evidence independently of retrieval scores.
const cases=[
 {q:'book museum tour',id:'greenhouse/01',trait:'paraphrase'},
 {q:'confirm budget vote',id:'board/01',trait:'partial overlap'},
 {q:'share attachment volunteers',id:'weaving/01',trait:'partial overlap'},
 {q:'cancel session',id:'glider/01',trait:'new zero-overlap judgment'},
 {q:'water south roses',id:'garden/01',trait:'exact'},
 {q:'book comet photography',id:null,trait:'irrelevant single synonym'},
 {q:'meteorite exhibit',id:null,trait:'out of vocabulary'},
];
const assert=(test,why)=>{if(!test)throw Error(why);};
function evaluate(expand) {
 return cases.map(({q,id,trait})=>{
   const rs=searchLocal(q,corpus,{expand});
   const ranked=rs.map(r=>r.source.meetingId+'/'+r.source.segmentId);
   return {q,trait,id,top:ranked[0]||null,rank:id?(ranked.indexOf(id)+1||null):null};
 });
}
const baseline=evaluate(false),hybrid=evaluate(true);
const summary=rows=>({mrr:rows.filter(r=>r.id).reduce((s,r)=>s+(r.rank?1/r.rank:0),0)/rows.filter(r=>r.id).length,
 noAnswerFalsePositives:rows.filter(r=>!r.id&&r.top).length,rows});
assert(baseline.find(r=>r.trait==='paraphrase').rank===null,'baseline should miss zero-overlap');
assert(hybrid.find(r=>r.trait==='paraphrase').rank!==null,'hybrid should surface zero-overlap');
assert(hybrid.find(r=>r.trait==='new zero-overlap judgment').rank!==null,'hybrid should surface new cancellation passage');
assert(summary(hybrid).noAnswerFalsePositives===0,'unexpected false positive');
const draft=followUp({query:'confirm budget',segments:corpus.filter(d=>d.meetingId==='indigo'),proposalId:'test'});
assert(draft.status==='proposed'&&draft.proposal.sources[0].meetingId==='indigo','default hybrid should ground drafts');
assert(followUp({query:'share file',segments:corpus.filter(d=>d.meetingId==='iron'),proposalId:'test'}).status==='insufficient_evidence','negative expansion should abstain');
console.log(JSON.stringify({bm25:summary(baseline),hybrid:summary(hybrid),checks:'passed'},null,2));
