import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {readVideoMeetConfig} from '../server.js';
import {openMongoAuthStore} from '../mongo-auth-store.js';
import {configureInviteBeta} from '../beta-runtime.js';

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
  await assert.rejects(configureInviteBeta({env:{VIDEOMEET_INVITE_BETA:'true'},config,authStore:{openBetaLedger(){assert.fail('opened private ledger')}}}));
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
