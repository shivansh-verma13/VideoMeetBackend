import test from 'node:test';
import assert from 'node:assert/strict';
import {createInternalApprovalLookup,createInternalApprovalReader,createMongoApprovalNonceStore} from './approval-lookup.mjs';

const origin='https://videomeet.example.test',key=Buffer.alloc(32,42),clock=()=>1797500000000;
const draft={userId:'fictional-owner',proposalId:'fictional-proposal',status:'approved',
  title:'Moon lab',body:'Reserve a fictional telescope',sources:[{meetingId:'moonlab',segmentId:'s1'}]};
function fixture(extra={}){
  let approval={...draft,internal:'exclude'}, request, reads=0;
  const nonces=new Set();
  const lookup=createInternalApprovalLookup({key,origin,now:clock,
    reserveNonce(nonce){if(nonces.has(nonce))return false;nonces.add(nonce);return true;},
    readApproved(){reads++;return approval;},...extra});
  const reader=createInternalApprovalReader({key,origin,now:clock,fetcher(url,init){
    assert.equal(init.credentials,'omit');assert.equal(init.redirect,'error');
    request=new Request(url,init);return lookup(request.clone());
  }});
  return {lookup,reader,request:()=>request,reads:()=>reads,set(value){approval=value;}};
}

test('lookup revalidates each read and exports only matching approval fields',async()=>{
  const f=fixture();
  assert.deepEqual(await f.reader(draft.userId,draft.proposalId),draft);
  for(const update of [null,{...draft,userId:'different-owner'},{...draft,status:'withdrawn'}]){
    f.set(update);assert.equal(await f.reader(draft.userId,draft.proposalId),null);
  }
  assert.equal(f.reads(),4);
});

test('unsigned, replayed, tampered and expired reads never reach the approval store',async()=>{
  const f=fixture();
  await f.reader(draft.userId,draft.proposalId);
  const req=f.request();
  const replay=await f.lookup(req.clone());
  assert.equal(replay.status,401);assert.equal(replay.headers.get('cache-control'),'no-store');
  assert.equal((await f.lookup(new Request(req.url,{method:'POST',headers:req.headers,
    body:'{"userId":"other","proposalId":"fictional-proposal"}'}))).status,401);
  assert.equal((await f.lookup(new Request(req.url,{method:'POST',headers:{'content-type':'application/json'},body:'{}'}))).status,401);
  assert.equal(f.reads(),1);
  const stale=fixture({now:()=>clock()+31000});
  assert.equal(await stale.reader(draft.userId,draft.proposalId),null);
  assert.equal(stale.reads(),0);
});

test('duplicate nonces and storage outages fail closed',async()=>{
  let row;
  const m=createMongoApprovalNonceStore({insertOne(doc){
    if(row)throw Object.assign(Error('duplicate'),{code:11000});row=doc;
  }});
  assert.equal(await m.reserveNonce('one',new Date(clock()+1)),true);
  assert.equal(await m.reserveNonce('one',new Date(clock()+1)),false);
  const unavailable=fixture({reserveNonce(){throw Error('offline');}});
  assert.equal(await unavailable.reader(draft.userId,draft.proposalId),null);
  assert.equal(unavailable.reads(),0);
});