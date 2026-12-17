// Opt-in operator script. Does not provision clusters, discover credentials,
// contact paid APIs, or log driver errors. Node 24 and npm ci required.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp, rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as pause} from "node:timers/promises";
import {MongoClient} from "mongodb";
import {io as connect} from "socket.io-client";
import {createIndexedFictionalSpeech} from "../meeting-ai/indexed-fictional-speech.mjs";
import {liveTranscriptVectorIndex} from "../meeting-ai/live-atlas-transcript-candidates.mjs";
import {liveVectorTtlIndex} from "../meeting-ai/live-atlas-vector-writer.mjs";
import {createVideoMeetServer, readVideoMeetConfig} from "../server.js";

const database = "videomeet_synthetic_review";
const env = process.env;
const label = randomUUID().replaceAll("-", "");
const stopAt = Date.now() + 132_000;
const hardStop = setTimeout(() => {
  console.error("FAIL: global smoke timeout; verify disposable cluster cleanup");
  process.exit(1);
}, 165_000);
let phase = "validate isolated target";
let runtime, client, directory, db;
const owned = [], sockets = [];
function verifyURI() {
  assert.equal(env.VIDEOMEET_SYNTHETIC_ATLAS_APPROVED, "yes");
  const uri = new URL(env.VIDEOMEET_SYNTHETIC_MONGO_URI ?? "");
  const host = env.VIDEOMEET_SYNTHETIC_MONGO_HOST;
  assert.equal(uri.protocol, "mongodb+srv:");
  assert.equal(uri.hostname, host);
  assert.match(host, /^[a-z0-9][a-z0-9-]*\.[a-z0-9]+\.mongodb\.net$/);
  assert.ok(uri.username && uri.password);
  assert.ok(["/", "", "/" + database].includes(uri.pathname));
  assert.ok(!uri.hash && !uri.port);
  for (const [key, value] of uri.searchParams) {
    assert.ok((key === "authSource" && value === "admin") ||
      (key === "retryWrites" && ["true", "false"].includes(value)) ||
      (key === "w" && value === "majority") ||
      (key === "appName" && /^[a-zA-Z0-9 _-]{1,80}$/.test(value)));
  }
  return uri.href;
}
async function poll(action, predicate) {
  while (Date.now() < stopAt) {
    const result = await action();
    if (predicate(result)) return result;
    await pause(650);
  }
  throw Error("poll timeout");
}
const assertGone = async (vectors, principal, roomId) => {
  assert.equal(await vectors.countDocuments({tenantId:principal.tenantId,meetingId:roomId}),0);
};
// Deterministic 384D test vectors, not MiniLM or a semantic relevance test.
async function embedFixture(text) {
  const result = Array(384).fill(0);
  result[/courtyard|thursday/i.test(text) ? 0 : 1] = 1;
  return result;
}

try {
  client = new MongoClient(verifyURI(), {
    serverSelectionTimeoutMS:6500, connectTimeoutMS:6000, timeoutMS:9000,
    maxPoolSize:4, appName:"VideoMeetSyntheticReview",
  });
  phase = "connect disposable cluster";
  await client.connect();
  db = client.db(database);
  phase = "create isolated consent and vector collections";
  async function create(kind) {
    const name = "smoke_" + label + "_" + kind;
    const collection = await db.createCollection(name);
    owned.push(name);
    return collection;
  }
  const consentCollection = await create("consent");
  const vectors = await create("vectors");
  phase = "create TTL index";
  const ttl = await vectors.createIndex(liveVectorTtlIndex.key, {
    name:liveVectorTtlIndex.name,expireAfterSeconds:liveVectorTtlIndex.expireAfterSeconds,
  });
  const indexes = await vectors.indexes();
  assert.ok(indexes.some(index => index.name===ttl && index.key.expiresAt===1 && index.expireAfterSeconds===0));
  phase = "start Atlas Vector Search index";
  const index = liveTranscriptVectorIndex(384);
  assert.equal(await vectors.createSearchIndex(index),index.name);

  // Review's server and accounts remain on localhost. Only the two disposable
  // Mongo collections receive fictional words or vectors.
  phase = "create fictional accounts and signed-in call";
  directory = await mkdtemp(join(tmpdir(),"videomeet-atlas-smoke-"));
  const reserve = createServer().listen(0,"127.0.0.1");
  await once(reserve,"listening");
  const port = reserve.address().port;
  await new Promise(resolve=>reserve.close(resolve));
  const origin = "http://127.0.0.1:"+port;
  const config = readVideoMeetConfig({
    VIDEOMEET_AUTH_ENABLED:"true",VIDEOMEET_ALLOW_INSECURE_LOOPBACK:"true",
    VIDEOMEET_AUTH_ORIGIN:origin,VIDEOMEET_AUTH_DB_PATH:join(directory,"accounts.sqlite"),
  });
  const tenantId = "synthetict_" + label;
  const modelVersion = "synthetic_fixture_v1";
  const expected = new Set();
  const {ledger,verifiedCallConsent,publishLatest} = createIndexedFictionalSpeech({
    explicitlyFictional:true,client,consentCollection,vectors,dimensions:384,modelVersion,
    embedLocal:embedFixture,findVerifiedScope:async accountIds=>
      accountIds.length===2 && accountIds.every(id=>expected.has(id))
        ? {tenantId,accountIds,fictional:true} : null,
  });
  let call, deadline, vectorQueries=0, vectorHits=0, failVector=false;
  const atlasCollection = {aggregate(pipeline,options) {
    vectorQueries++;
    if(failVector) throw Error("simulated vector provider outage");
    return {async toArray() {
      const actual = await vectors.aggregate(pipeline,options).toArray();
      vectorHits += actual.length;
      return actual;
    }};
  }};
  runtime = createVideoMeetServer(config,{
    loopbackSpeechLedger:ledger,
    loopbackLiveAtlas:{collection:atlasCollection,embedLocal:embedFixture,modelVersion,
      dimensions:384,searchMs:1400},
    verifiedCallConsent:{
      ...verifiedCallConsent,
      async answered(actual,caller,callee) {
        // This local-only lease is assigned by the server harness, not sent
        // by either participant and never substitutes a public relay lease.
        deadline = Date.now()+150_000;
        actual.expiresAt = deadline;
        const ready = await verifiedCallConsent.answered(actual,caller,callee);
        if(ready) call=actual;
        return ready;
      },
    },
  });
  runtime.server.listen(port,"127.0.0.1");
  await once(runtime.server,"listening");
  const http=(path,cookie,body,method="POST")=>fetch(origin+path,{
    method, signal:AbortSignal.timeout(6500),
    headers:{Origin:origin,...(cookie&&{Cookie:cookie}),...(body&&{"Content-Type":"application/json"})},
    body:body && JSON.stringify(body),
  });
  async function signup(kind) {
    const created=await http("/auth/signup",null,{
      username:"syn"+kind+label.slice(0,12), password:randomUUID()+randomUUID(),
    });
    assert.equal(created.status,201);
    const cookie=created.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const signed=await http("/auth/session",cookie,null,"GET");
    assert.equal(signed.status,200);
    const {user:{id}}=await signed.json();
    return {cookie,principal:{tenantId,accountId:id}};
  }
  const host=await signup("host"),guest=await signup("guest"),outsider=await signup("other");
  for(const actor of [host,guest])expected.add(actor.principal.accountId);
  async function socket(actor) {
    const s=connect(origin,{autoConnect:false,reconnection:false,forceNew:true,transports:["websocket"],
      extraHeaders:{Origin:origin,Cookie:actor.cookie}});
    sockets.push(s);
    const connected=once(s,"connect",{signal:AbortSignal.timeout(5000)});
    s.connect();
    await connected;
    return s;
  }
  const a=await socket(host),b=await socket(guest);
  const callId="synthetic_"+label;
  const ringing=once(b,"calluser",{signal:AbortSignal.timeout(5000)});
  const ack=await a.timeout(5000).emitWithAck("calluser",{
    callId,userToCall:b.id,signalData:{type:"offer"},name:"Fictional Atlas reviewer",
  });
  assert.equal(ack.ok,true);
  await ringing;
  const accepted=once(a,"callaccepted",{signal:AbortSignal.timeout(5000)});
  b.emit("answercall",{callId,signal:{type:"answer"}});
  await accepted;
  const post=(action,actor,body)=>http("/meeting-ai/speech/"+action,actor.cookie,body);
  const scope=await poll(async()=>{
    const response=await post("scope",host,{});
    return response.ok ? response.json() : null;
  }, value=>Boolean(call && value?.fictional));
  const refs={roomId:scope.roomId,epoch:scope.epoch};
  assert.equal(await publishLatest(call,host.principal),"lexical");
  for(const actor of [host,guest])assert.equal((await post("consent",actor,{...refs,granted:true})).status,200);

  phase = "publish exact revision transactionally";
  const line="The fictional courtyard review moved to Thursday.";
  async function append(ordinal,text) {
    const response=await post("segments",host,{...refs,streamId:"synthetic",ordinal,text});
    assert.equal(response.status,200);
    return response.json();
  }
  const first=await append(0,"Fictional equipment inventory is unchanged.");
  assert.equal(await publishLatest(call,host.principal),"indexed");
  const latest=await append(1,line);
  assert.equal(await publishLatest(call,outsider.principal),"lexical");
  assert.equal(await publishLatest(call,guest.principal),"indexed");
  const filter={tenantId,meetingId:refs.roomId};
  assert.equal(await vectors.countDocuments({...filter,revision:first.revision}),0);
  const written=await vectors.find({...filter,revision:latest.revision}).toArray();
  assert.equal(written.length,2);
  assert.ok(written.every(row=>row.expiresAt.getTime()===deadline && row.text===undefined &&
    row.modelVersion===modelVersion && row.generation===refs.epoch &&
    row.participantIds.length===2 && row.participantIds.every(id=>expected.has(id))));

  phase = "wait for Atlas Vector Search readiness";
  await poll(()=>vectors.listSearchIndexes(index.name).toArray(),rows=>rows.some(row=>
    row.name===index.name && row.queryable===true && row.status==="READY"));
  const q={...refs,revision:latest.revision,question:"When is the courtyard review?"};
  phase = "verify real Atlas returns the signed-in citation";
  const answer=await poll(async()=>{
    const response=await post("answer",guest,q);
    assert.equal(response.status,200);
    return response.json();
  }, answer=>vectorHits>0 && answer.evidence?.some(x=>x.ref.segmentId===latest.segmentId));
  assert.ok(answer.body.some(part=>part.text===line));
  assert.ok(answer.evidence.every(x=>x.ref.revision===latest.revision && x.ref.generation===refs.epoch));
  assert.equal(answer.saved,false);
  assert.deepEqual(answer.actions,[]);
  const beforeDenied=vectorQueries;
  assert.equal((await post("answer",outsider,q)).status,404);
  assert.equal((await post("answer",guest,{...q,revision:first.revision})).status,404);
  assert.equal(vectorQueries,beforeDenied);

  phase = "verify lexical fallback on simulated vector outage";
  failVector=true;
  const fallback=await post("answer",guest,q);
  assert.equal(fallback.status,200);
  assert.ok((await fallback.json()).body.some(part=>part.text===line));
  assert.equal(vectorQueries,beforeDenied+1);
  failVector=false;

  phase = "withdraw and prove zero vectors plus no stale citation";
  const withdraw=await post("consent",guest,{...refs,granted:false});
  assert.equal(withdraw.status,200);
  assert.equal((await withdraw.json()).consented,false);
  await assertGone(vectors,host.principal,refs.roomId);
  const beforeRevoked=vectorQueries;
  assert.equal((await post("answer",host,q)).status,404);
  assert.equal(await publishLatest(call,host.principal),"lexical");
  assert.equal(vectorQueries,beforeRevoked);
  await assertGone(vectors,host.principal,refs.roomId);
  console.log("PASS: signed-in fictional revision, real Atlas vector hit, lexical outage fallback, transactional withdrawal, zero rows");
  console.log("Embedding evidence: synthetic 384D fixture only; not a MiniLM or semantic relevance test");
} catch {
  process.exitCode=1;
  console.error("FAIL: " + phase);
} finally {
  for(const socket of sockets) socket.disconnect();
  async function clean(fn) {try {await fn();} catch {process.exitCode=1;console.error("FAIL: synthetic cleanup incomplete");}}
  if(runtime)await clean(()=>runtime.close());
  // Acknowledge ownership only after successful createCollection; never drop
  // a database, an existing collection, or any user-supplied collection name.
  for(const name of owned.reverse())await clean(()=>db.collection(name).drop());
  if(client)await clean(()=>client.close());
  if(directory)await clean(()=>rm(directory,{recursive:true,force:true}));
  clearTimeout(hardStop);
}
