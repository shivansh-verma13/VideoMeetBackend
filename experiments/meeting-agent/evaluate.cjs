// Run with: node experiments/meeting-agent/evaluate.cjs
const {train,search,followUp,saveApproved}=require('./retrieval.cjs');
const fixture=(meetingId,q,action,noise,hard=false)=>({q,relevant:'02',segments:[
 {meetingId,segmentId:'01',text:noise},
 {meetingId,segmentId:'02',text:action},
 {meetingId,segmentId:'03',text:hard?'Agreed: the room opens at ten.':'Bring the fictional meeting sketches.'}]});
const training=[
 fixture('train-orchid','orchid budget','Action: confirm the orchid budget before Friday.','The orchid budget worksheet is still blank.'),
 fixture('train-compass','compass availability','Action: check availability for the compass workshop.','The compass availability topic was postponed.'),
 fixture('train-plover','plover rehearsal','Action: schedule the plover rehearsal on Monday.','The plover rehearsal calendar is open.'),
];
const held=[
 fixture('hold-lantern','lantern launch','Action: publish the launch checklist for lantern.','Lantern launch chatter was off topic.',true),
 fixture('hold-copper','copper checklist','Action: verify the checklist for copper.','Copper checklist was the previous agenda.'),
 fixture('hold-petal','petal backup','Action: make a petal backup before lunch.','Petal backup briefly appeared in a footer.'),
 fixture('hold-pine','pine venue','Action: book the pine venue.','The pine venue had blue chairs.'),
 fixture('hold-mica','mica window','Action: confirm the installation window for mica.','Mica window summary not discussed.'),
 fixture('hold-frost','frost signoff','We decided to get frost signoff by Tuesday.','Frost signoff notes live in a separate archive.'),
];
const assert=(v,m)=>{if(!v)throw Error(m)};
async function main(){
 assert(!held.some(h=>training.some(t=>t.segments[0].meetingId===h.segments[0].meetingId)),'meeting leakage');
 const w=train(training);
 const catalog=held.flatMap(h=>h.segments);
 const metrics=weights=>{const ranks=held.map(h=>search(h.q,catalog,weights).findIndex(x=>x.source.meetingId===h.segments[0].meetingId&&x.source.segmentId===h.relevant)+1);return {mrr:ranks.reduce((a,r)=>a+(r?1/r:0),0)/ranks.length,ndcg3:ranks.reduce((a,r)=>a+(r>0&&r<=3?1/Math.log2(r+1):0),0)/ranks.length,hitAt1:ranks.filter(r=>r===1).length/ranks.length};};
 const baseline=metrics(), learned=metrics(w);
 const query=held[0].q, segments=held[0].segments;
 const d=followUp({query,segments,weights:w,proposalId:'fictional-1'});
 assert(d.status==='proposed'&&d.proposal.sources[0].segmentId==='02','citation');
 assert(followUp({query,segments,weights:w,proposalId:'a',knownTasks:[d.proposal.body]}).status==='duplicate','duplicate');
 assert(followUp({query:'giraffe',segments,weights:w,proposalId:'b'}).status==='insufficient_evidence','no evidence');
 let calls=0,approved=null;
 const params={ownerId:'fixture-owner',proposalId:'fictional-1',approvalStore:{getApproved:async()=>approved},
 writer:{create:async(owner,p,options)=>{assert(p===d.proposal&&options.idempotencyKey===p.proposalId,'approved payload');calls++;}}};
 async function reject(overrides={}){try{await saveApproved({...params,...overrides})}catch(e){assert(e.message==='approval required','wrong rejection');return}throw Error('expected approval denial');}
 await reject();
 approved={ownerId:'wrong-owner',proposal:d.proposal};await reject();
 approved={ownerId:'fixture-owner',proposal:{...d.proposal,proposalId:'wrong-proposal'}};await reject();
 assert(calls===0,'preapproval write');
 approved={ownerId:'fixture-owner',proposal:d.proposal};await saveApproved(params);
 assert(calls===1,'approved write');
 console.log(JSON.stringify({trainingMeetings:training.length,heldOutMeetings:held.length,baseline,learned,weights:w,checks:'passed'},null,2));
}
main().catch(e=>{console.error(e);process.exitCode=1});