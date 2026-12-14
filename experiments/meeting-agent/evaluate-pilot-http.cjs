const {createServer}=require('node:http');
const {once}=require('node:events');
const assert=require('node:assert/strict');
const {createPilotHandler}=require('./pilot-http.cjs');
async function main(){
 let state='granted',lookup=0;
 const server=createServer(createPilotHandler({
   authenticate:async req=>req.headers.authorization==='Bearer owner-test'?{ownerId:'owner'}:req.headers.authorization==='Bearer stranger-test'?{ownerId:'stranger'}:null,
   loadMeeting:async({meetingId})=>{
    lookup++;
    if(meetingId==='missing')return null;
    // Intentionally returns another owner's record for denied test; pilot still rechecks.
    return {ownerId:'owner',meetingId,revision:7,consent:{status:state,dataset:meetingId==='real'?'real':'fictional',purposes:['search','draft']},
     segments:[{segmentId:'a1',text:'Action: verify funding with the treasurer before noon.'},
     {segmentId:'z1',text:'The room will open at eleven.'}],
     knownTasks:meetingId==='duplicate'?['Verify funding with the treasurer before noon.']:[]};
   }
 }));
 server.listen(0,'127.0.0.1');
 await once(server,'listening');
 try{
  const endpoint='http://127.0.0.1:'+server.address().port+'/pilot/meeting-intelligence';
  const base={meetingId:'demo',mode:'search',query:'confirm budget',optIn:true};
  const req=async(b=base,token='owner-test',opts={})=>{
   const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(b),...opts});
   return {status:r.status,body:await r.json(),cache:r.headers.get('cache-control')};
  };
  assert.equal((await req(base,null)).status,401);
  assert.equal((await req({...base,optIn:false})).status,400);
  assert.equal((await req({...base,transcript:'fake override'})).status,400);
  assert.equal((await req(base,'owner-test',{body:'broken json'})).status,400);
  assert.equal((await req({...base,query:'q'.repeat(5000)})).status,413);
  assert.equal(lookup,0);
  assert.equal((await req(base,'stranger-test')).status,404);
  assert.equal((await req({...base,meetingId:'missing'})).status,404);
  assert.equal((await req({...base,meetingId:'real'})).status,404);
  state='revoked';
  assert.equal((await req()).status,404);
  state='granted';
  const search=await req();
  assert.equal(search.status,200);assert.equal(search.cache,'no-store');
  assert.equal(search.body.revision,7);
  assert.deepEqual(search.body.results[0].source,{meetingId:'demo',segmentId:'a1'});
  const draft=await req({...base,mode:'draft'});
  assert.equal(draft.status,200);assert.equal(draft.body.status,'proposed');assert.equal(draft.body.canSave,false);
  assert.deepEqual(draft.body.proposal.sources,[{meetingId:'demo',segmentId:'a1'}]);
  assert.equal((await req({...base,mode:'draft',meetingId:'duplicate'})).body.status,'duplicate');
  assert.equal((await req({...base,mode:'save'})).status,400);
  assert.equal((await req({...base,query:'seahorse'})).body.results.length,0);
  console.log('PASS: actual loopback HTTP exercised auth, ownership, server consent, opt-in, bounds, exact citation and revision, draft, duplicate, and no save.');
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
main().catch(e=>{console.error(e);process.exitCode=1});
