import assert from 'node:assert/strict';
import test from 'node:test';
import {createConsentLedger} from './consent-ledger.mjs';
import {createSpeechCitedAnswer} from './speech-cited-answer.mjs';

const host={tenantId:'fictional',accountId:'host'},guest={...host,accountId:'guest'};
const meeting={tenantId:host.tenantId,roomId:'fictional-meeting'};
const original='The budget review is Monday.';
const revised='The budget review is Friday.';
const line={streamId:'test',ordinal:0,text:original};

async function setup(t,{reviewCorrections=true}={}){
  let clock=2000;
  let doc;
  const collection={
    async findOne({_id}){return doc?._id===_id?structuredClone(doc):null;},
    async insertOne(next){assert.equal(doc,undefined);doc=structuredClone(next);},
    async replaceOne({_id,version},next){
      if(doc?._id!==_id || doc.version!==version)return {modifiedCount:0};
      doc=structuredClone(next); return {modifiedCount:1};
    },
  };
  const now=()=>clock;
  const ledger=createConsentLedger(collection,{reviewCorrections,now});
  const epoch=await ledger.setRoom({...meeting,roster:['host','guest'],rosterSequence:1});
  const feed={roomId:meeting.roomId,epoch};
  for(const actor of [host,guest])await ledger.setConsent(actor,{...feed,granted:true});
  const receipt=await ledger.appendSpeech(guest,{...feed,...line});
  const refs={...feed,revision:receipt.revision}, cite={...refs,segmentId:receipt.segmentId};
  const correction={...cite,text:revised,confirmation:'confirm-transcript-correction'};
  async function retain(){
    for (const actor of [host,guest]) await ledger.allowPostCallRecap(actor,feed);
    return ledger.finishForPostCallRecap({...meeting,epoch});
  }
  return {collection,ledger,feed,receipt,refs,cite,correction,retain,now,moveTo:n=>{clock=n;}};
}

test('live correction invalidates current answers and preserves explicit historical evidence only while consent holds', async t=>{
  const {ledger,refs,feed,cite,correction,receipt}=await setup(t);
  const ask=createSpeechCitedAnswer(ledger);
  const q='When is the budget review?';
  assert.match(JSON.stringify(await ask(host,refs,q)),/Monday/);
  assert.equal(await ledger.correctSpeech(host,correction),null);
  assert.equal(await ledger.correctSpeech({...guest,tenantId:'other'},correction),null);
  assert.equal(await ledger.correctSpeech(guest,{...correction,confirmation:null}),null);
  const changed=await ledger.correctSpeech(guest,correction);
  assert.deepEqual(changed,{revision:1,segmentId:cite.segmentId});
  assert.equal(await ledger.readRevision(host,refs),null);
  assert.doesNotMatch(JSON.stringify(await ask(host,refs,q)),/Monday|Friday/);
  const fresh={...refs,revision:changed.revision};
  assert.match(JSON.stringify(await ask(host,fresh,q)),/Friday/);
  assert.deepEqual(await ledger.readExactHistoricalCitation(host,cite),{...receipt,text:original,superseded:true});
  assert.equal(await ledger.readExactHistoricalCitation({...host,accountId:'outsider'},cite),null);
  assert.deepEqual(await ledger.appendSpeech(guest,{...feed,...line}),receipt);
  assert.equal(await ledger.appendSpeech(guest,{...feed,...line,text:revised}),null);
  await ledger.appendSpeech(host,{...feed,...line,text:'Checking the agenda.'});
  assert.equal((await ledger.readExactHistoricalCitation(host,cite)).text,original);
  await ledger.setConsent(guest,{...feed,granted:false});
  assert.equal(await ledger.readExactHistoricalCitation(host,cite),null);
  assert.equal(await ledger.readRevision(host,fresh),null);
  assert.equal(await ledger.correctSpeech(guest,{...correction,revision:2}),null);
});

test('retained correction supersedes post-call answers; expiry is unchanged',async t=>{
  const {ledger,refs,cite,correction,retain,moveTo}=await setup(t);
  assert.equal(await retain(),0);
  const retainedAsk=createSpeechCitedAnswer(ledger,{finalized:true});
  assert.match(JSON.stringify(await retainedAsk(host,refs,'When is the budget review?')),/Monday/);
  const updated=await ledger.correctSpeech(guest,correction);
  assert.equal(await ledger.readFinalizedSpeech(host,refs),null);
  const fresh={...refs,revision:updated.revision};
  assert.match(JSON.stringify(await retainedAsk(host,fresh,'When is the budget review?')),/Friday/);
  assert.equal((await ledger.readExactHistoricalCitation(host,cite)).text,original);
  moveTo(2000+24*60*60*1000);
  assert.equal(await ledger.readExactHistoricalCitation(host,cite),null);
  assert.equal(await ledger.readFinalizedSpeech(host,fresh),null);
});

test('only one correction can win at the same revision; feature is off by default',async t=>{
  const {ledger,cite,correction,collection}=await setup(t);
  const previous=await Promise.all([ledger.correctSpeech(guest,correction),
    ledger.correctSpeech(guest,{...correction,text:'The budget review is Tuesday.'})]);
  assert.equal(previous.filter(Boolean).length,1);
  assert.equal(await ledger.correctSpeech(guest,correction),null);
  const disabled=createConsentLedger(collection);
  assert.equal(await disabled.readExactHistoricalCitation(host,cite),null);
  assert.equal(await disabled.correctSpeech(guest,{...correction,revision:1,text:'Different day.'}),null);
});

test('a withdrawal between correction read and CAS wins and clears evidence',async t=>{
  const {ledger,feed,cite,correction,collection}=await setup(t);
  const originalReplace=collection.replaceOne;
  let intercept=true;
  collection.replaceOne=async (where,write)=>{
    if(intercept && write.snapshot?.correctionHistory){
      intercept=false;
      await ledger.setConsent(host,{...feed,granted:false});
    }
    return originalReplace(where,write);
  };
  assert.equal(await ledger.correctSpeech(guest,correction),null);
  assert.equal(await ledger.readExactHistoricalCitation(host,cite),null);
});
