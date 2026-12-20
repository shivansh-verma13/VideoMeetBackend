import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readVideoMeetConfig} from '../server.js';
import {openMongoAuthStore} from '../mongo-auth-store.js';

const env={VIDEOMEET_AUTH_ENABLED:'true',VIDEOMEET_AUTH_ORIGIN:'https://video.example.test',VIDEOMEET_PUBLIC_MONGODB_URI:'mongodb+srv://fiction:password@fake.mongodb.net/videomeet_public'};
test('public Mongo name and origin stay independent from private staging',async()=>{
  const config=readVideoMeetConfig(env);
  assert.equal(config.auth.mongoMode,'public');
  assert.equal(config.auth.publicSignup,false);
  for(const extra of [
    {VIDEOMEET_PUBLIC_MONGODB_URI:'mongodb+srv://fiction:password@fake.mongodb.net/videomeet_staging'},
    {VIDEOMEET_STAGING_MONGODB_URI:'mongodb+srv://staging.mongodb.net/'},
    {VIDEOMEET_AUTH_DB_PATH:'/tmp/fake'},
    {VIDEOMEET_AUTH_ORIGIN:'https://videomeet-private-call-test.onrender.com'},
    {VIDEOMEET_AUTH_ORIGIN:'http://127.0.0.1:4666'},
    {VIDEOMEET_PUBLIC_MONGODB_URI:'mongodb+srv://fake.mongodb.net/videomeet_public'},
  ]) assert.throws(()=>readVideoMeetConfig({...env,...extra}));
});
const fixtureUri=process.env.VIDEOMEET_TEST_MONGODB_URI;
test('disposable Mongo replica set shares exact signup capacity and atomically revokes deleted account', {skip:!fixtureUri,timeout:50000},async t=>{
  assert.match(fixtureUri,/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=vmfixture$/);
  const uri=fixtureUri.replace('/?','/videomeet_public?');
  const a=await openMongoAuthStore(uri,{mode:'public'});
  t.after(()=>a.close());
  const b=await openMongoAuthStore(uri,{mode:'public'});
  t.after(()=>b.close());
  const tick=randomUUID(),time=Date.now();
  const admitted=await Promise.all(Array.from({length:22},(_,i)=>(i%2?a:b).attempt(tick,time,86400000,20)));
  assert.equal(admitted.filter(Boolean).length,20);
  assert.equal(await a.attempt(tick,time,86400000,20),false);
  const key=randomUUID(),salt=randomBytes(16),expected=randomBytes(64);
  const user=await a.signup(key,key,salt,expected);
  const ids=[randomUUID(),randomUUID()];
  assert.equal(await a.addSession(ids[0],user,time+60000,time,{key,expected}),true);
  assert.equal(await b.addSession(ids[1],user,time+60000,time,{key,expected}),true);
  const fakeDigest=randomBytes(32).toString('hex');
  assert.equal(await b.replaceRecoveryCodes(key,user.id,expected,ids[1],time,[fakeDigest]),true);
  assert.equal(await b.deleteAccount(key,user.id,expected,randomUUID(),time),false);
  assert.equal(await b.deleteAccount(key,user.id,randomBytes(64),ids[0],time),false);
  assert.ok(await a.session(ids[1],time));
  assert.equal(await b.deleteAccount(key,user.id,expected,ids[0],time),true);
  assert.equal(await a.account(key),null);
  assert.equal(await a.session(ids[0],time),null);
  assert.equal(await b.session(ids[1],time),null);
  assert.equal(await a.resetWithRecoveryCode(key,fakeDigest,salt,expected),false);
  assert.equal(await b.addSession(randomUUID(),user,time+60000,time,{key,expected}),false);
  await assert.rejects(a.openBetaLedger('fixture'),/Public accounts/);
});

test('account deletion removes shared history and fences pending retained receipts across clients', {skip:!fixtureUri,timeout:50000},async t=>{
  assert.match(fixtureUri,/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=vmfixture$/);
  const uri=fixtureUri.replace('/?','/videomeet_public?');
  const a=await openMongoAuthStore(uri,{mode:'public'});
  t.after(()=>a.close());
  const b=await openMongoAuthStore(uri,{mode:'public'});
  t.after(()=>b.close());
  const key=randomUUID(),otherKey=randomUUID(),salt=randomBytes(16),expected=randomBytes(64),session=randomUUID();
  const deleted=await a.signup(key,key,salt,expected);
  const survivor=await b.signup(otherKey,otherKey,salt,expected);
  const time=Date.now(),tenantId='public-videomeet';
  assert.equal(await a.addSession(session,deleted,time+60000,time,{key,expected}),true);
  const first=await a.openPublicReviewedHistory();
  const second=await b.openPublicReviewedHistory();
  const actor={tenantId,accountId:survivor.id};
  const receipt=()=>{
    const roomId=randomUUID(),epoch=randomUUID(),participantIds=[deleted.id,survivor.id];
    return {tenantId,roomId,epoch,participantIds,ownerId:survivor.id,closedAt:Date.now(),revision:1,
      approvals:participantIds.map(accountId=>({accountId,epoch,revision:1})),
      segments:[{segmentId:randomUUID(),speakerId:deleted.id,text:'Fictional decision'}]};
  };
  const saved=receipt(),pending=receipt();
  assert.ok(await first.persistClosed(saved));
  assert.ok(await second.readFinalizedSpeech(actor,saved));
  const [,removed]=await Promise.all([first.persistClosed(pending),b.deleteAccount(key,deleted.id,expected,session,time)]);
  assert.equal(removed,true);
  assert.deepEqual(await first.locateRecentReviewedMeetings(actor),[]);
  assert.equal(await second.readFinalizedSpeech(actor,saved),null);
  assert.equal(await second.readOwnerFinalizedSpeech(actor,pending),null);
  assert.equal(await second.persistClosed(saved),null);
  assert.equal(await first.persistClosed(pending),null);
  assert.equal(await first.persistClosed(receipt()),null);
});
