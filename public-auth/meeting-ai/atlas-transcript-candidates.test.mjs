import test from 'node:test';
import assert from 'node:assert/strict';
import {createAtlasTranscriptCandidates,transcriptVectorIndex} from './atlas-transcript-candidates.mjs';

test('vector search prefilters and re-authorizes revocation/revision before returning exact text',async()=>{
 const p={tenantId:'t',accountId:'fictional'}, row={tenantId:'t',meetingId:'m',revision:1,generation:'gen',segmentId:'s',score:.9};
 let revoked=false, aggregateCalls=0,cites=0;
 const search=createAtlasTranscriptCandidates({dimensions:2,modelVersion:'concept_v1',
  collection:{aggregate([stage,projection],opts){
   aggregateCalls++;assert.deepEqual(stage.$vectorSearch.filter.$and,[{tenantId:{$eq:'t'}},{participantIds:{$eq:'fictional'}},{meetingId:{$in:['m']}},{current:{$eq:true}},{modelVersion:{$eq:'concept_v1'}}]);
   assert.equal(projection.$project.text,undefined);assert.equal(opts.maxTimeMS,2500);
   return {toArray:async()=>[{...row,tenantId:'other'},{...row,meetingId:'denied'},{...row,revision:0},row]};
  }},
  maySearch:async (_p,m)=>m==='m',cite:async(principal,ref)=>{cites++;assert.equal(principal,p);return !revoked&&ref.revision===1?{text:'Exact fictional quotation'}:null;}
 });
 assert.deepEqual(await search(p,{meetingIds:['m','denied'],vector:[1,0]}),[{score:.9,ref:{type:'meetingSegment',meetingId:'m',revision:1,generation:'gen',segmentId:'s'},segment:{text:'Exact fictional quotation'}}]);
 assert.equal(cites,2);
 revoked=true;
 assert.deepEqual(await search(p,{meetingIds:['m'],vector:[1,0]}),[]);
 assert.deepEqual(await search(p,{meetingIds:['denied'],vector:[1,0]}),[]);
 await assert.rejects(search(p,{meetingIds:['m'],vector:[1,0,0]}),/Invalid/);
 assert.equal(aggregateCalls,2);
 assert.equal(transcriptVectorIndex(384).definition.fields[0].numDimensions,384);
});
