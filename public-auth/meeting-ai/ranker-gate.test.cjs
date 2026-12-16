const test=require('node:test');
const assert=require('node:assert/strict');
const {rankAuthorized,evaluateGate}=require('./ranker-gate.cjs');
const {searchLocal}=require('./search-local.cjs');
const {training,holdout,run}=require('./ranker-benchmark.cjs');
test('ranking is deterministic and admits exactly the authorized baseline citation set',()=>{
 const {weights}=run();
 for(const {q,segments} of holdout){
   const base=searchLocal(q,segments);
   const ranked=rankAuthorized(q,segments,weights);
   assert.deepEqual(ranked.map(x=>x.source.segmentId).sort(),base.map(x=>x.source.segmentId).sort());
   assert.deepEqual(ranked,rankAuthorized(q,segments,weights));
   assert.deepEqual(rankAuthorized(q,segments,[1,NaN,1]),base);
 }
});
test('benchmark guards meeting splits and never turns on hosted AI',()=>{
 assert.throws(()=>evaluateGate({training,holdout:[...holdout,training[0]]}),/meeting_group_leakage/);
 const result=run();
 assert.equal(result.hostedEnabled,false);
 assert.equal(result.trainingMeetings,6);
 assert.equal(result.holdoutMeetings,9);
 assert.equal(result.candidate.total,7);
 assert.equal(result.candidate.abstentions,2);
 assert.equal(result.candidate.falseAnswers,0);
});
