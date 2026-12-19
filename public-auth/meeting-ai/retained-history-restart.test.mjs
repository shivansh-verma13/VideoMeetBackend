import test from 'node:test';
import assert from 'node:assert/strict';
import {scopeReviewedMongo} from './scoped-reviewed-mongo.mjs';
import {createConsentLedger} from './private-reviewed-consent-ledger.mjs';
import {createVerifiedCallConsent} from './private-reviewed-call-consent.mjs';
function source(){
 const tenantId='sandbox-a', accountId='guest';
 let now=100;
 const preset=(roomId,expiresAt,fictionalOwnerId='host',tenant=tenantId)=>{
   const epoch='epoch-'+roomId,revision=1;
   return {_id:JSON.stringify([tenant,roomId]),tenantId:tenant,roomId,epoch,
    active:false,roster:['guest','host'],version:1,finalized:{expiresAt,fictionalOwnerId,revision,
    segments:[{segmentId:'line-'+roomId,text:'Approved '+roomId}]}};
 };
 const rows=[preset('older',3000),preset('newest',4000),preset('wrong-tenant',8000,'host','sandbox-b'),
   preset('unconfirmed',9000,null)];
 const requests=[];
 const mongo={async findOne(query,options){
   requests.push({query,options});
   let found=rows.filter(r=>Object.entries(query).every(([path,wanted])=>{
    let v=path.split('.').reduce((x,k)=>x?.[k],r);
    if(wanted?.$type)return typeof v===wanted.$type;
    if(wanted?.$gt!==undefined)return v>wanted.$gt;
    return Array.isArray(v)?v.includes(wanted):v===wanted;
   }));
   if(options?.sort)found.sort((a,b)=>b.finalized.expiresAt-a.finalized.expiresAt||a._id.localeCompare(b._id));
   const row=found.at(0); if(!row)return null;
   const copy=structuredClone(row);
   if(options?.projection&&copy.finalized)delete copy.finalized.segments;
   return copy;
 },async replaceOne(q,next){
   const i=rows.findIndex(x=>x._id===q._id&&x.version===q.version);
   if(i===-1)return {modifiedCount:0};
   rows[i]=next;return {modifiedCount:1};
 }};
 const restart=()=>createVerifiedCallConsent({ledger:createConsentLedger(scopeReviewedMongo(mongo,tenantId),{now:()=>now}),
    findVerifiedScope:async()=>null, now:()=>now});
 const ref=roomId=>({roomId,epoch:'epoch-'+roomId,revision:1});
 return {restart,ref,requests,accountId,advance:n=>{now=n;}};
}
test('cold staging bridge loads latest authorized real retained record, and accepts an older exact reference',async()=>{
 const z=source(),app=z.restart();
 assert.equal((await app.readLatestFictionalRecap(z.accountId)).roomId,'newest');
 const old=await app.withLatestFictionalRecap(z.accountId,(_p,_r,s)=>s,z.ref('older'));
 assert.deepEqual(old?.segments,[{segmentId:'line-older',text:'Approved older'}]);
 assert.equal(await app.readLatestFictionalRecap('outsider'),null);
 assert.equal(await app.withLatestFictionalRecap(z.accountId,()=>true,z.ref('wrong-tenant')),null);
 assert.equal(await app.withLatestFictionalRecap(z.accountId,()=>true,{...z.ref('older'),revision:2}),null);
 const query=z.requests.find(x=>x.options?.sort);
 assert.deepEqual(query.options.sort,{'finalized.expiresAt':-1,_id:1});
 assert.equal(query.query.tenantId,'sandbox-a');
 assert.equal(query.query.roster,'guest');
 assert.equal(query.options.projection['finalized.segments'],undefined);
});
test('cold withdrawal invalidates evidence before responding; a subsequent brief can use the older allowed meeting',async()=>{
 const z=source(), app=z.restart();
 const result=await app.withLatestFictionalRecap(z.accountId,async()=>{assert.equal(await z.restart().withdrawLatestFictionalRecap(z.accountId,z.ref('newest')),true);return 'must not leave';});
 assert.equal(result,null);
 assert.equal((await z.restart().readLatestFictionalRecap(z.accountId)).roomId,'older');
 z.advance(3500);
 assert.equal(await z.restart().readLatestFictionalRecap(z.accountId),null);
});
test('an expired recap cannot return after asynchronous composition',async()=>{
 const z=source();
 assert.equal(await z.restart().withLatestFictionalRecap(z.accountId,()=>{z.advance(5000);return 'must not leave';}),null);
});
