import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {request} from 'node:http';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createVideoMeetServer,readVideoMeetConfig} from '../server.js';
import {openAuthStore} from '../auth-store.js';

const origin='https://video.example.test';
const fake={username:'fiction-user',password:'Fictional password 123'};
function call(server,path,{method='GET',cookie,body}={}){
  return new Promise((resolve,reject)=>{
    const req=request({host:'127.0.0.1',port:server.address().port,path,method,headers:{Host:new URL(origin).host,Origin:origin,...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{})}},res=>{
      const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>resolve({status:res.statusCode,cookie:res.headers['set-cookie']?.[0],text:Buffer.concat(chunks).toString()}));
    });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
}
async function runtime(t,{signup=false,seed=false}={}){
  const dir=await mkdtemp(join(tmpdir(),'video-public-fixture-'));
  const path=join(dir,'auth.sqlite');
  if(seed){
    const store=openAuthStore(path);
    const now=Date.now();
    for(let i=0;i<20;i++)assert.equal(store.attempt('public-signup-global-v1',now,86400000,20),true);
    store.close();
  }
  const config=readVideoMeetConfig({VIDEOMEET_AUTH_ENABLED:'true',VIDEOMEET_AUTH_ORIGIN:origin,VIDEOMEET_AUTH_DB_PATH:path,...(signup?{VIDEOMEET_PUBLIC_SIGNUP:'true'}:{})});
  const r=createVideoMeetServer(config);
  r.server.listen(0,'127.0.0.1');
  await once(r.server,'listening');
  t.after(async()=>{await r.close();await rm(dir,{recursive:true,force:true})});
  return r.server;
}
test('optional public account neither advertises relay nor permits authenticated signaling',async t=>{
  const server=await runtime(t,{signup:true});
  const config=await call(server,'/videomeet/config');
  assert.deepEqual(JSON.parse(config.text),{mode:'product',callMode:'off',signupEnabled:true,accountDeletionEnabled:false});
  const registered=await call(server,'/auth/signup',{method:'POST',body:fake});
  assert.equal(registered.status,201);
  assert.match(registered.cookie,/HttpOnly/);
  assert.match(registered.cookie,/Secure/);
  assert.match(registered.cookie,/SameSite=Strict/);
  const cookie=registered.cookie.split(';')[0];
  assert.equal(JSON.parse((await call(server,'/auth/session',{cookie})).text).authenticated,true);
  assert.equal((await call(server,'/videomeet/relay',{method:'POST',cookie})).status,404);
  assert.notEqual((await call(server,'/socket.io/?EIO=4&transport=polling',{cookie})).status,200);
});
test('public signup opt-in defaults off; enabled signup has a durable global request ceiling',async t=>{
  const closed=await runtime(t);
  assert.deepEqual(JSON.parse((await call(closed,'/videomeet/config')).text),{mode:'product',callMode:'off',signupEnabled:false,accountDeletionEnabled:false});
  assert.equal((await call(closed,'/auth/signup',{method:'POST',body:fake})).status,503);
  const limited=await runtime(t,{signup:true,seed:true});
  assert.equal((await call(limited,'/auth/signup',{method:'POST',body:fake})).status,429);
});

test('public deletion endpoint requires password confirmation and the current signed-in session',async t=>{
  // Real route, password hashing and session lookups; Mongo integration verifies the DB write.
  const store=openAuthStore();
  let deletes=0;
  store.deleteAccount=async(key,ownerId,expected,sessionKey,time)=>{
    assert.equal(key,fake.username);
    assert.equal((await store.session(sessionKey,time)).id,ownerId);
    assert.deepEqual(Buffer.from(expected),Buffer.from((await store.account(key)).expected));
    deletes++;
    await store.revoke(sessionKey);
    return true;
  };
  const config=readVideoMeetConfig({VIDEOMEET_AUTH_ENABLED:'true',VIDEOMEET_AUTH_ORIGIN:origin,VIDEOMEET_PUBLIC_SIGNUP:'true',VIDEOMEET_PUBLIC_MONGODB_URI:'mongodb+srv://fiction:password@fake.mongodb.net/videomeet_public'});
  const r=createVideoMeetServer(config,{authStore:store});r.server.listen(0,'127.0.0.1');
  await once(r.server,'listening');
  t.after(()=>r.close());
  assert.deepEqual(JSON.parse((await call(r.server,'/videomeet/config')).text),{mode:'product',callMode:'off',signupEnabled:true,accountDeletionEnabled:true});
  const signed=await call(r.server,'/auth/signup',{method:'POST',body:fake});
  assert.equal(signed.status,201);
  const cookie=signed.cookie.split(';')[0];
  const endpoint='/auth/delete-account';
  assert.equal((await call(r.server,endpoint,{method:'POST',body:{password:fake.password}})).status,401);
  assert.equal((await call(r.server,endpoint,{method:'POST',cookie,body:{password:'wrong'}})).status,401);
  assert.equal(deletes,0);
  const removed=await call(r.server,endpoint,{method:'POST',cookie,body:{password:fake.password}});
  assert.equal(removed.status,204);
  assert.match(removed.cookie,/__Host-videomeet_session=;/);
  assert.equal(deletes,1);
  assert.equal(JSON.parse((await call(r.server,'/auth/session',{cookie})).text).authenticated,false);
});

test('sample does not advertise public account capabilities',async t=>{
  const r=createVideoMeetServer();
  r.server.listen(0,'127.0.0.1');
  await once(r.server,'listening');
  t.after(()=>r.close());
  assert.deepEqual(JSON.parse((await call(r.server,'/videomeet/config')).text),{mode:'sample',callMode:'off'});
});
