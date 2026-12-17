import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createServer } from "node:net";
import { once } from "node:events";
import { io as connect } from "socket.io-client";
import { createVerifiedCallConsent } from "./meeting-ai/verified-call-consent.mjs";
import { createConsentLedger } from "./meeting-ai/consent-ledger.mjs";
import { createVideoMeetServer, readVideoMeetConfig } from "./server.js";

async function testServer(t, options = {}) {
  const temp = await mkdtemp(join(tmpdir(), "videomeet-test-"));
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  await new Promise(resolve => reserve.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const ui = join(temp, "ui");
  await mkdir(ui);
  await writeFile(join(ui, "index.html"), "fictional Screening Room UI");
  const config = readVideoMeetConfig({
    VIDEOMEET_AUTH_ENABLED: "true", VIDEOMEET_ALLOW_INSECURE_LOOPBACK: "true",
    VIDEOMEET_AUTH_ORIGIN: origin, VIDEOMEET_AUTH_DB_PATH: join(temp, "fixture.sqlite"),
    VIDEOMEET_UI_DIR: ui,
  });
  let time = Date.now();
  const runtime = createVideoMeetServer(config, { now: () => time, sessionSweepMs: 25, ...options });
  runtime.server.listen(port, "127.0.0.1");
  await once(runtime.server, "listening");
  const clients = [];
  t.after(async () => {
    for (const socket of clients) socket.disconnect();
    await runtime.close();
    await rm(temp, { recursive: true, force: true });
  });
  const auth = (path, { cookie, data, origin: from = origin, method = "POST" } = {}) =>
    fetch(origin + "/auth/" + path, {
      method,
      headers: { Origin: from, ...(cookie && { Cookie: cookie }), ...(data && { "Content-Type": "application/json" }) },
      body: data && JSON.stringify(data),
    });
  const signup = async (username) => {
    const response = await auth("signup", { data: { username, password: "fictional passphrase never used elsewhere" } });
    assert.equal(response.status, 201);
    const setCookie = response.headers.get("set-cookie");
    assert.equal(/(?:^|; )Path=\/(?:;|$)/.test(setCookie), true);
    assert.equal(/; HttpOnly(?:;|$)/.test(setCookie), true);
    assert.equal(/; SameSite=Strict(?:;|$)/.test(setCookie), true);
    assert.equal((await response.json()).user.username, username);
    return setCookie.split(";")[0];
  };
  const client = (cookie, { transports = ["polling", "websocket"], from = origin } = {}) => {
    const socket = connect(origin, {
      autoConnect: false, reconnection: false, forceNew: true, transports,
      extraHeaders: { Origin: from, ...(cookie && { Cookie: cookie }) },
    });
    clients.push(socket);
    return socket;
  };
  return {
    origin, auth, signup, client,
    expire: () => { time += 9 * 60 * 60 * 1000; },
  };
}

function next(socket, event) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { socket.off(event, handler); reject(Error("Timed out awaiting " + event)); }, 5000);
    const handler = (...args) => { clearTimeout(timeout); resolve(args); };
    socket.once(event, handler);
  });
}
async function open(socket) {
  const connected = next(socket, "connect");
  socket.connect();
  await connected;
}
async function offered(caller, callee, callId) {
  const ringing = next(callee, "calluser");
  const ack = await caller.timeout(4000).emitWithAck("calluser", {
    callId, userToCall: callee.id, signalData: { type: "offer" }, name: "Fictional tester",
  });
  assert.deepEqual(ack, { ok: true });
  assert.equal((await ringing)[0].from, caller.id);
  const accepted = next(caller, "callaccepted");
  callee.emit("answercall", { callId, signal: { type: "answer" } });
  assert.equal((await accepted)[0].callId, callId);
}

test("product configuration fails closed without storage or explicit local opt-in", () => {
  const env = { VIDEOMEET_AUTH_ENABLED: "true", VIDEOMEET_AUTH_ORIGIN: "http://localhost:8123" };
  assert.throws(() => readVideoMeetConfig(env), /persistent auth database/);
  assert.throws(() => readVideoMeetConfig({ ...env, VIDEOMEET_AUTH_DB_PATH: "/fictional" }), /requires HTTPS/);
  assert.equal(readVideoMeetConfig({}).auth, null);
});

test("same-origin product entry, valid account sessions, both call directions, and logout cleanup", async t => {
  const { origin, auth, signup, client } = await testServer(t);
  assert.equal(await (await fetch(origin + "/")).text(), "fictional Screening Room UI");
  const boot = await fetch(origin + "/videomeet/config");
  assert.deepEqual(await boot.json(), { mode: "product", callMode: "local-test" });
  assert.equal(boot.headers.get("cache-control"), "no-store");
  const first = await signup("fictional-first"), second = await signup("fictional-second");
  const a = client(first, { transports: ["polling"] });
  const b = client(second, { transports: ["websocket"] });
  await Promise.all([open(a), open(b)]);
  await offered(a, b, "first-call");
  const ended = next(b, "callended");
  a.emit("endcall", { callId: "first-call" });
  assert.equal((await ended)[0].callId, "first-call");
  await offered(b, a, "reverse-call");
  const disconnected = next(a, "disconnect");
  const survivor = next(b, "callended");
  assert.equal((await auth("logout", { cookie: first })).status, 204);
  assert.equal((await disconnected)[0], "io server disconnect");
  assert.equal((await survivor)[0].callId, "reverse-call");
  assert.equal(b.connected, true);
});

test("admission denies absent sessions and only permits the configured origin", async t => {
  const { signup, client } = await testServer(t);
  const cookie = await signup("fictional-boundary");
  for (const socket of [
    client(null, { transports: ["polling"] }),
    client(null, { transports: ["websocket"] }),
    client(cookie, { from: "https://unrelated.example", transports: ["websocket"] }),
  ]) {
    const refused = next(socket, "connect_error");
    socket.connect();
    await refused;
    assert.equal(socket.connected, false);
  }
});

test("idle socket is disconnected when its authenticated session expires", async t => {
  const { signup, client, expire } = await testServer(t);
  const a = client(await signup("fictional-expiry"), { transports: ["websocket"] });
  await open(a);
  const ended = next(a, "disconnect");
  expire();
  assert.equal((await ended)[0], "io server disconnect");
});

test("signed-in browser transport can upgrade from polling to WebSocket", async t => {
  const { signup, client } = await testServer(t);
  const socket = client(await signup("fictional-upgrade"));
  const ready = next(socket, "connect");
  socket.connect();
  const upgraded = next(socket.io.engine, "upgrade");
  await ready;
  assert.equal((await upgraded)[0].name, "websocket");
});

test("a relay adapter without an invite admission guard remains disabled", async t => {
  let providerCalled = false;
  const {origin, signup, client} = await testServer(t, {
    relayBudget: async () => { providerCalled = true; throw new Error("must fail closed"); },
  });
  assert.deepEqual(await (await fetch(origin + "/videomeet/config")).json(), {mode: "product", callMode: "off"});
  const cookie = await signup("fictional-no-beta");
  const refused = client(cookie, {transports:["websocket"]});
  const denied = next(refused, "connect_error");
  refused.connect();
  await denied;
  const blocked = await fetch(origin + "/videomeet/relay", {
    method: "POST", headers: { Origin: origin, Cookie: cookie },
  });
  assert.equal(blocked.status, 404);
  assert.equal(providerCalled, false);
});

test("disabling the beta relay route leaves signed-in entry working", async t => {
  const {origin, signup, auth} = await testServer(t);
  const cookie = await signup("rollback-fixture");
  const response = await fetch(origin + "/videomeet/relay", {
    method: "POST", headers: {Origin: origin, Cookie:cookie},
  });
  assert.equal(response.status, 404);
  const session = await auth("session",{cookie,method:"GET"});
  assert.equal((await session.json()).user.username, "rollback-fixture");
});

test("invite beta config discloses mode, not credentials, and gates signaling", async t => {
  const {origin,signup,auth,client}=await testServer(t,{
    betaCanSignal: async id => id === allowedID,
    relayBudget: async user => user?.id === allowedID
      ? {status:200,config:{iceTransportPolicy:"relay",iceServers:[]},expiresAt:123456,readyAt:120}
      : {status:403,code:"invite_required"},
  });
  let allowedID;
  assert.deepEqual(await (await fetch(origin+"/videomeet/config")).json(),{mode:"product",relayMode:"invite-beta",callMode:"invite-beta"});
  const allowed=await signup("beta-allowed");
  allowedID=(await (await auth("session",{cookie:allowed,method:"GET"})).json()).user.id;
  assert.ok(allowedID);
  const stranger=client(await signup("beta-uninvited"),{transports:["websocket"]});
  const denied=next(stranger,"connect_error");
  stranger.connect();
  await denied;
  await open(client(allowed));
  const relay = (cookie, from = origin) => fetch(origin + "/videomeet/relay", {
    method: "POST", headers: { Origin: from, ...(cookie ? { Cookie: cookie } : {}) },
  });
  assert.equal((await relay()).status, 403);
  assert.equal((await relay(allowed,"http://fictional.invalid")).status, 403);
  const out = await relay(allowed);
  assert.equal(out.headers.get("cache-control"), "no-store");
  assert.equal((await out.json()).readyAt, 120);
  await auth("logout", {cookie: allowed});
  assert.equal((await relay(allowed)).status, 403);
});

test("signed-in sockets establish scoped AI consent; redial does not carry it over", async t => {
  const docs = new Map(), writes = [];
  const ledger = createConsentLedger({
    async findOne({_id}) { return structuredClone(docs.get(_id) ?? null); },
    async insertOne(doc) { docs.set(doc._id, structuredClone(doc)); writes.push(doc); },
    async replaceOne({_id, version},next) {
      if(docs.get(_id)?.version!==version)return {modifiedCount:0};
      docs.set(_id,structuredClone(next));writes.push(next);return {modifiedCount:1};
    },
  });
  let calls = [], allowed;
  const bridge=createVerifiedCallConsent({ledger,findVerifiedScope:async accounts=>
    accounts.every(a=>allowed.includes(a))?{tenantId:"fictional",accountIds:allowed}:null});
  const verifiedCallConsent={
    answered(call,...sockets){const opened=bridge.answered(call,...sockets);calls.push({call,opened});return opened;},
    ended(call){return bridge.ended(call);},
  };
  const {auth,signup,client}=await testServer(t,{verifiedCallConsent});
  const [a,b]=await Promise.all([signup("call-consent-host"),signup("call-consent-guest")]);
  const session=async cookie=>(await (await auth("session",{method:"GET",cookie})).json()).user.id;
  allowed=await Promise.all([session(a),session(b)]);
  const [caller,callee]=[client(a),client(b)];await Promise.all([open(caller),open(callee)]);
  await offered(caller,callee,"browser-supplied-id");
  const current=calls[0];const room=await current.opened;
  assert.notEqual(room.roomId,"browser-supplied-id");
  assert.deepEqual([...docs.values()][0].roster.slice().sort(),allowed.slice().sort());
  const principals=allowed.map(accountId=>({accountId,tenantId:"fictional"}));
  assert.equal(await bridge.authorize(current.call,principals[0]),false);
  for(const p of principals)assert.equal(await bridge.setConsent(current.call,p,true),true);
  assert.equal(await bridge.authorize(current.call,principals[0]),true);
  const ended=next(callee,"callended");caller.emit("endcall",{callId:"browser-supplied-id"});await ended;
  assert.equal(await bridge.authorize(current.call,principals[0]),false);
  await offered(callee,caller,"browser-supplied-id");
  const redial=calls[1];assert.notEqual((await redial.opened).roomId,room.roomId);
  assert.equal(await bridge.authorize(redial.call,principals[0]),false);
  assert.ok(writes.some(x=>x.roomId===room.roomId&&!x.active));
});

function fictionalLedger() {
  const docs = new Map();
  return createConsentLedger({
    async findOne({ _id }) { return structuredClone(docs.get(_id) ?? null); },
    async insertOne(doc) { docs.set(doc._id, structuredClone(doc)); },
    async replaceOne({ _id, version }, doc) {
      if (docs.get(_id)?.version !== version) return { modifiedCount: 0 };
      docs.set(_id, structuredClone(doc));
      return { modifiedCount: 1 };
    },
  });
}

// Opt in with the absolute path to Video-Meet's frontend/webrtc/src/screening
// at 1001847a0f283e54affbec3262c312cde728a864 (fictional speech bridge).
const bridgeDir = process.env.VIDEOMEET_TEST_SPEECH_BRIDGE_DIR;
test("loopback speech is off by default and answers only for opted-in actual call sessions", { timeout: 15_000 }, async t => {
  const ledger = fictionalLedger();
  const disabled = await testServer(t);
  assert.equal((await fetch(disabled.origin + "/meeting-ai/speech/segments", {method:"POST"})).status, 404);
  assert.equal((await fetch(disabled.origin + "/meeting-ai/speech/answer", {method:"POST"})).status, 404);
  assert.throws(() => createVideoMeetServer({}, { loopbackSpeechLedger: ledger }), /isolated loopback/);
  const verified = createVerifiedCallConsent({ ledger, async findVerifiedScope(accountIds) {
    return { tenantId:"fixture", accountIds, fictional:true };
  } });
  let published, atlasRow, stall=false, calls=0, aborted=0;
  const loopbackLiveAtlas = { dimensions:2, modelVersion:"fixture-v1", now:()=>1000,
    embedLocal:async (_question,signal)=>{assert.equal(signal.aborted,false);return [1,0];},
    searchMs:25, collection:{aggregate(pipeline,{signal,maxTimeMS}) {
      calls++;
      const filter=pipeline[0].$vectorSearch.filter.$and;
      assert.equal(maxTimeMS,2500);
      assert.deepEqual(filter.find(x=>x.expiresAt).expiresAt.$gt,new Date(1000));
      assert.equal(filter.find(x=>x.modelVersion).modelVersion.$eq,"fixture-v1");
      assert.equal(filter.find(x=>x.tenantId).tenantId.$eq,"fixture");
      assert.equal(filter.find(x=>x.meetingId).meetingId.$eq,atlasRow.meetingId);
      assert.equal(filter.find(x=>x.generation).generation.$eq,atlasRow.generation);
      assert.equal(filter.find(x=>x.revision).revision.$eq,atlasRow.revision);
      assert.ok(filter.find(x=>x.participantIds).participantIds.$eq);
      return {toArray:()=>stall ? new Promise((_,reject)=>signal.addEventListener("abort",()=>{
        aborted++;
        reject(Error("test provider timeout"));
      },{once:true})) : Promise.resolve([{...atlasRow,text:"Not trusted fake quote"}])};
    }},
  };
  assert.throws(() => createVideoMeetServer({}, {loopbackLiveAtlas}), /isolated loopback/);
  const scopeReady = new Promise(resolve => { published = resolve; });
  const server = await testServer(t, {loopbackSpeechLedger:ledger, loopbackLiveAtlas, verifiedCallConsent:{
    ...verified,
    async answered(call,...participants) {
      const result=await verified.answered(call,...participants);
      published(result);
      return result;
    },
  }});
  const aCookie=await server.signup("speech-host");
  const bCookie=await server.signup("speech-guest");
  const eCookie=await server.signup("speech-outsider");
  const caller=server.client(aCookie),callee=server.client(bCookie);
  await Promise.all([open(caller),open(callee)]);
  await offered(caller,callee,"fictional-speech-call");
  const {roomId}=await scopeReady;
  const post=(path,cookie,data,origin=server.origin)=>fetch(server.origin+"/meeting-ai/speech/"+path,{
    method:"POST",headers:{Cookie:cookie,Origin:origin,"Content-Type":"application/json"},body:JSON.stringify(data),
  });
  assert.equal((await post("scope",eCookie,{})).status,404);
  assert.equal((await post("scope",aCookie,{},"https://unrelated.invalid")).status,403);
  assert.equal((await post("scope",aCookie,{roomId})).status,400);
  const scope = async cookie => {
    const response=await post("scope",cookie,{});
    assert.equal(response.status,200);
    assert.equal(response.headers.get("Cache-Control"),"no-store");
    return response.json();
  };
  const initial=await scope(aCookie), {epoch}=initial;
  assert.deepEqual(initial,{roomId,epoch,fictional:true,granted:false,consented:false});
  const beforeConsent=(await (await post("capability",aCookie,{})).json());
  assert.equal(beforeConsent.during,null);
  assert.equal(beforeConsent.caption.consented,false);
  assert.equal(beforeConsent.caption.askedByOther,false);
  const consent = (cookie, expected, granted) => post("consent",cookie,{
    roomId:expected.roomId,epoch:expected.epoch,granted,
  });
  assert.equal((await consent(eCookie,initial,true)).status,404);
  const payload={roomId,epoch,streamId:"fixture",ordinal:0,text:"The fictional launch moves to Thursday."};
  const captionScope={roomId,epoch,callId:"fictional-speech-call"};
  assert.equal((await post("caption-lease",aCookie,captionScope)).status,404);
  assert.equal((await post("segments",aCookie,payload,"https://unrelated.invalid")).status,403);
  assert.equal((await post("segments",aCookie,payload)).status,404);
  assert.deepEqual(await (await consent(aCookie,initial,true)).json(),
    {...initial,granted:true});
  assert.deepEqual(await scope(bCookie),initial);
  assert.equal((await (await post("capability",bCookie,{})).json()).caption.askedByOther,true);
  assert.deepEqual(await (await consent(bCookie,initial,true)).json(),
    {...initial,granted:true,consented:true});
  const lease=await post("caption-lease",aCookie,captionScope);
  assert.equal(lease.status,200);
  const granted=await lease.json();
  assert.deepEqual(granted,{...captionScope,granted:true,allParticipants:true,expiresAt:granted.expiresAt});
  assert.ok(granted.expiresAt > Date.now() && granted.expiresAt <= Date.now()+3500);
  assert.equal((await post("caption-lease",aCookie,{...captionScope,callId:"stale"})).status,404);
  assert.equal((await post("caption-lease",eCookie,captionScope)).status,404);
  assert.equal((await post("segments",eCookie,payload)).status,404);
  let result, checkRevokedClient, questionClient;
  if (bridgeDir) {
    const fromFrontend = file => import(pathToFileURL(join(bridgeDir, file)).href);
    const { createLoopbackSpeechReview } = await fromFrontend("loopbackSpeechReview.mjs");
    const { createLocalSpeechCapture } = await fromFrontend("localSpeechCapture.mjs");
    // The dependency seams synthesize speech and attach the authenticated
    // cookie for Node fetch; the server and loopback transport are real.
    let recognizer, notified;
    const requests = [];
    const review = createLoopbackSpeechReview({
      explicitlyFictional:true,browserOrigin:server.origin,uuid:()=>"fixture",
      async fetcher(path, init) {
        assert.ok(["/meeting-ai/speech/segments","/meeting-ai/speech/answer",
          "/meeting-ai/speech/scope"].includes(path));
        assert.equal(init.credentials,"same-origin");
        assert.equal(init.redirect,"error");
        if(path.endsWith("/segments")) requests.push(JSON.parse(init.body));
        const response=await fetch(server.origin+path,{
          ...init, headers:{...init.headers, Cookie:aCookie, Origin:server.origin},
        });
        if(path.endsWith("/segments")) result=response;
        return response;
      },
    });
    assert.deepEqual(await review.refresh(),{...initial,granted:true,consented:true});
    t.after(()=>review.close());
    questionClient=review.openAnswer();
    assert.ok(questionClient);
    t.after(()=>questionClient.cancel());
    class FictionalRecognition {
      processLocally = false;
      quality = "";
      static async available(options) {
        assert.deepEqual(options,{langs:["en-US"],processLocally:true,quality:"conversation"});
        return "available";
      }
      start(track) {
        assert.equal(track, syntheticTrack);
        assert.equal(this.processLocally,true);
        recognizer=this;
      }
      abort() {}
    }
    const syntheticTrack = {kind:"audio",readyState:"live",enabled:true,muted:false};
    const stream=review.openSpeech();
    assert.ok(stream);
    const delivered=new Promise(resolve=>{notified=resolve;});
    const capture=createLocalSpeechCapture({
      Recognition:FictionalRecognition, isGranted:scope=>review.current()?.consented===true&&scope===review.current()?.epoch,
      onSegment:async segment=>notified(await stream.onSegment(segment)),
    });
    t.after(()=>{stream.cancel();capture.cancel();});
    assert.equal(await capture.prepare(),true);
    assert.equal(capture.start({epoch,track:syntheticTrack}),true);
    const speechResult={resultIndex:0,results:[Object.assign([{transcript:payload.text}],{isFinal:true})]};
    recognizer.onresult(speechResult);
    assert.equal(await delivered,true);
    assert.deepEqual(requests,[payload]);
    checkRevokedClient=async()=>{
      // The server denies writes even while the client still has stale consent.
      assert.equal(await stream.onSegment({...payload,ordinal:1}),false);
      assert.equal(requests.length,2);
      assert.equal(result.status,404);
      assert.equal((await review.refresh()).consented,false);
      assert.equal(await stream.onSegment({...payload,ordinal:2}),false);
      assert.equal(requests.length,2);
    };
  } else {
    result=await post("segments",aCookie,payload);
  }
  assert.equal(result.status,200);
  assert.equal(result.headers.get("Cache-Control"),"no-store");
  const {revision,segmentId}=await result.json();
  const query={roomId,epoch,revision};
  assert.deepEqual(await (await post("revision",bCookie,query)).json(),
    {revision,segments:[{segmentId,text:payload.text}]});
  const captionFeed = {...captionScope,revision};
  const fromOther = await post("caption-feed",bCookie,captionFeed);
  assert.equal(fromOther.headers.get("Cache-Control"),"no-store");
  assert.deepEqual(await fromOther.json(),{revision,segments:[{id:segmentId,speaker:"Other participant",text:payload.text}]});
  assert.deepEqual(await (await post("caption-feed",aCookie,captionFeed)).json(),
    {revision,segments:[{id:segmentId,speaker:"You",text:payload.text}]});
  assert.equal((await post("caption-feed",eCookie,captionFeed)).status,404);
  assert.equal((await post("caption-feed",aCookie,{...captionFeed,callId:"old-call"})).status,404);
  assert.equal((await post("caption-feed",aCookie,{...captionFeed,revision:revision+1})).status,404);
  assert.equal((await post("caption-feed",aCookie,captionFeed,"https://unrelated.invalid")).status,403);

  atlasRow={tenantId:"fixture",meetingId:roomId,generation:epoch,revision,segmentId,current:true,
    modelVersion:"fixture-v1",expiresAt:new Date(2000),score:0.9};
  const question={...query,question:"When is the fictional launch?"};
  assert.equal((await post("answer",aCookie,question,"https://unrelated.invalid")).status,403);
  assert.equal((await post("answer",eCookie,question)).status,404);
  assert.equal((await post("answer",aCookie,{...question,revision:revision+1})).status,404);
  assert.equal((await post("answer",aCookie,{...question,question:"x".repeat(251)})).status,400);
  assert.equal(calls,0);
  const answerResponse=await post("answer",bCookie,question);
  assert.equal(answerResponse.status,200);
  assert.equal(answerResponse.headers.get("Cache-Control"),"no-store");
  const answer=await answerResponse.json();
  assert.equal(answer.status,"cited_excerpts");
  assert.equal(answer.body[0].text,payload.text);
  assert.deepEqual(answer.evidence[0].ref,{type:"meetingSegment",meetingId:roomId,generation:epoch,revision,segmentId});
  assert.deepEqual(answer.actions,[]);
  assert.equal(answer.saved,false);
  assert.equal(calls,1);
  stall=true;
  const fallback=await (await post("answer",bCookie,question)).json();
  assert.equal(aborted,1);
  assert.deepEqual(fallback,answer);
  stall=false;
  if (questionClient) {
    assert.deepEqual(await questionClient.ask(question),{
      status:"cited_excerpts",excerpts:[{text:payload.text,citation:{roomId,epoch,revision,segmentId}}],
    });
  }
  const unrelated=await (await post("answer",aCookie,{...question,question:"Who owns payroll?"})).json();
  assert.equal(unrelated.status,"no_answer");
  assert.deepEqual(unrelated.evidence,[]);
  const revoked=await (await consent(bCookie,initial,false)).json();
  assert.notEqual(revoked.epoch,initial.epoch);
  assert.deepEqual(await scope(aCookie),revoked);
  assert.equal(revoked.granted,false);
  assert.equal(revoked.consented,false);
  assert.equal((await consent(aCookie,initial,true)).status,404);
  assert.equal((await post("caption-feed",aCookie,captionFeed)).status,404);
  const callsBeforeRevoked=calls;
  assert.equal((await post("answer",aCookie,question)).status,404);
  assert.equal(calls,callsBeforeRevoked);
  if (questionClient) assert.equal(await questionClient.ask(question),null);
  await checkRevokedClient?.();
  assert.equal((await post("revision",aCookie,query)).status,404);
  assert.equal((await consent(aCookie,revoked,true)).status,200);
  assert.equal((await consent(bCookie,revoked,true)).status,200);
  assert.equal((await scope(aCookie)).consented,true);
  assert.equal((await post("answer",aCookie,{...question,epoch:revoked.epoch})).status,404);
  const fresh=await post("segments",aCookie,{...payload,epoch:revoked.epoch});
  assert.equal(fresh.status,200);
  const freshFeed={...captionFeed,epoch:revoked.epoch,revision:(await fresh.json()).revision};
  assert.equal((await post("caption-feed",bCookie,freshFeed)).status,200);
  const ended=next(callee,"callended");
  caller.emit("endcall",{callId:"fictional-speech-call"});
  await ended;
  assert.equal((await post("caption-feed",bCookie,freshFeed)).status,404);
  assert.equal((await post("segments",aCookie,payload)).status,404);
  assert.equal((await post("answer",aCookie,question)).status,404);
  assert.equal((await post("scope",aCookie,{})).status,404);
});

// Optional DOM test: dependency is intentionally not part of the public server.
// Supply the absolute jsdom lib/api.js path and the pinned frontend directory.
const domPath = process.env.VIDEOMEET_REVIEW_JSDOM;
test("two signed-in rehearsal panels share consent through real HTTP", {
  skip: !bridgeDir || !domPath, timeout: 15_000,
}, async t => {
  const { JSDOM } = await import(pathToFileURL(domPath).href);
  const { mountLoopbackSpeechPanel } = await import(pathToFileURL(join(bridgeDir,
    "loopbackSpeechPanel.mjs")).href);
  const ledger = fictionalLedger();
  const verified = createVerifiedCallConsent({ ledger, async findVerifiedScope(accountIds) {
    return { tenantId:"panel-fixture", accountIds, fictional:true };
  } });
  let resolved, callRef, hybridQueries=0;
  const roomReady = new Promise(resolve => { resolved = resolve; });
  const server = await testServer(t, { loopbackSpeechLedger:ledger, loopbackSpeechHybrid:{
    dimension:2, embedLocal:async()=>[1,0], vector:async()=>{ hybridQueries++; return []; },
  }, verifiedCallConsent:{
    ...verified, async answered(...args) { callRef=args[0]; const room = await verified.answered(...args); resolved(room); return room; },
  } });
  const [a,b,e] = await Promise.all(["panel-first","panel-second","panel-outsider"].map(server.signup));
  const caller=server.client(a), callee=server.client(b);
  await Promise.all([open(caller),open(callee)]);
  await offered(caller,callee,"panel-fixture-call");
  assert.ok((await roomReady).roomId);

  function panel(cookie) {
    const dom=new JSDOM("<main></main>",{url:server.origin});
    const root=dom.window.document.querySelector("main");
    const requests=[];
    const view=mountLoopbackSpeechPanel(root,{
      explicitlyFictional:true,browserOrigin:server.origin,
      async fetcher(path, init) {
        const response = await fetch(server.origin+path,{
          ...init, headers:{...init.headers,Origin:server.origin,Cookie:cookie},
        });
        requests.push([path.split("/").pop(),response.status]);
        return response;
      },
    });
    t.after(()=>{view.close();dom.window.close();});
    const [consent,refresh,add,ask,retention,load,withdraw]=root.querySelectorAll("button");
    return {root,consent,refresh,add,ask,retention,load,withdraw,requests};
  }
  async function until(check) {
    const deadline=Date.now()+2500;
    while (!check() && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(check(),"review state did not settle");
  }
  async function click(view, button) {
    if (!button) button=view.refresh;
    assert.equal(button.disabled,false);
    button.click();
    await until(()=>!view.refresh.disabled);
  }
  const first=panel(a), second=panel(b), outsider=panel(e);
  for (const view of [first,second,outsider]) {
    assert.equal(view.add.disabled,true);
    assert.equal(view.ask.disabled,true);
    assert.equal(view.retention.disabled,true);
    await click(view);
  }
  assert.equal(outsider.consent.disabled,true);
  assert.deepEqual(outsider.requests,[["scope",404]]);
  await click(first,first.consent);
  assert.match(first.root.textContent,/Waiting for the other/);
  assert.equal(first.add.disabled,true);
  await click(second,second.consent);
  await click(first);
  await click(first,first.add);
  await click(first,first.ask);
  assert.match(first.root.querySelector("blockquote").textContent,/Thursday/);
  assert.equal(hybridQueries,1);
  assert.match(first.root.querySelector("figcaption").textContent,/Transcript revision \d+/);
  for (const view of [first,second]) {
    await click(view,view.retention);
    assert.deepEqual(view.requests.at(-1),["recap-consent",200]);
    assert.equal(view.retention.disabled,true);
    assert.match(view.root.textContent,/This does not create a recap/);
  }
  await click(second,second.consent);
  assert.match(second.root.textContent,/Consent withdrawn/);
  await click(first);
  assert.equal(first.root.querySelector("blockquote"),null);
  assert.equal(first.ask.disabled,true);
  assert.equal(first.add.disabled,true);
  assert.equal(first.retention.disabled,true);
  assert.doesNotMatch(first.root.textContent,/Your approval was recorded/);
  await click(first,first.consent);
  await click(second);
  await click(second,second.consent);
  await click(first);
  await click(first,first.add);
  await click(first,first.retention);
  await click(second,second.retention);
  await click(first,first.load);
  assert.match(first.root.textContent,/No retained recap/);
  assert.ok(await verified.finishFictionalRecap(callRef));
  await click(outsider,outsider.load);
  assert.match(outsider.root.textContent,/No retained recap/);
  for (const view of [first,second]) {
    await click(view,view.load);
    assert.match(view.root.textContent,/Approved fictional transcript evidence/);
    assert.match(view.root.querySelector("blockquote").textContent,/Thursday/);
  }
  await click(second,second.withdraw);
  assert.match(second.root.textContent,/Recap removed for both participants/);
  await click(first,first.load);
  assert.match(first.root.textContent,/No retained recap/);
  assert.equal(first.root.querySelector("blockquote"),null);

  const ended=next(callee,"callended");
  caller.emit("endcall",{callId:"panel-fixture-call"});
  await ended;
  await click(first);
  assert.equal(first.consent.disabled,true);
  assert.deepEqual(first.requests.at(-1),["scope",404]);
});

test("fictional retention approval uses the signed-in participant, without exposing a finish route", async t => {
  const ledger=fictionalLedger();
  const verified=createVerifiedCallConsent({ledger, async findVerifiedScope(accountIds) {
    return {tenantId:"retention-fixture",accountIds,fictional:true};
  }});
  let announce, callRef, beforeVector, vectorCalls=0;
  const ready=new Promise(resolve=>{announce=resolve;});
  const server=await testServer(t,{loopbackSpeechLedger:ledger,loopbackSpeechHybrid:{
    dimension:2, embedLocal:async()=>[1,0], vector:async()=>{
      vectorCalls++;
      await beforeVector?.();
      throw Error("fictional vector outage");
    },
  },verifiedCallConsent:{
    ...verified,async answered(call,...participants){
      callRef=call;
      announce(await verified.answered(call,...participants));
    },
  }});
  const [a,b,e]=await Promise.all(["recap-first","recap-second","recap-outsider"].map(server.signup));
  const caller=server.client(a),callee=server.client(b);
  await Promise.all([open(caller),open(callee)]);
  await offered(caller,callee,"recap-fixture-call");
  const {roomId}=await ready;
  const post=(path,cookie,data,origin=server.origin)=>fetch(server.origin+"/meeting-ai/speech/"+path,{
    method:"POST",headers:{Origin:origin,"Content-Type":"application/json",...(cookie&&{Cookie:cookie})},
    body:JSON.stringify(data),
  });
  const {epoch}=await (await post("scope",a,{})).json();
  const scope={roomId,epoch};
  const approval={...scope,approveRetention:true};
  assert.equal((await post("recap-consent",null,approval)).status,401);
  assert.equal((await post("recap-consent",a,approval,"https://unrelated.invalid")).status,403);
  assert.equal((await post("recap-consent",a,approval)).status,404);
  for (const cookie of [a,b]) assert.equal((await post("consent",cookie,{...scope,granted:true})).status,200);
  assert.equal((await post("recap-consent",a,scope)).status,400);
  assert.equal((await post("recap-consent",a,{...approval,accountId:"other"})).status,400);
  assert.equal((await post("recap-consent",e,approval)).status,404);
  assert.equal((await post("recap-consent",a,{...approval,epoch:"stale"})).status,404);
  const line="Fictional budget review is Friday.";
  const write=await post("segments",a,{...scope,streamId:"fixture",ordinal:0,text:line});
  assert.equal(write.status,200);
  const {revision}=await write.json();
  for (const cookie of [a,b]) {
    const response=await post("recap-consent",cookie,approval);
    assert.equal(response.status,200);
    assert.equal(response.headers.get("Cache-Control"),"no-store");
    assert.deepEqual(await response.json(),{approved:true,retentionHours:24});
  }
  assert.equal((await post("finish",a,scope)).status,404);
  assert.equal((await post("recap",a,{})).status,404);
  const frontendClientPath=process.env.VIDEOMEET_PHASED_CLIENT_PATH;
  let phasedClient;
  if (frontendClientPath) {
    const {createPhasedMeetingClient}=await import(pathToFileURL(frontendClientPath).href);
    phasedClient=createPhasedMeetingClient({privateReviewEnabled:true,allowLoopback:true,
      origin:server.origin,browserOrigin:server.origin,fetcher:(path,init)=>fetch(server.origin+path,{
        ...init,headers:{...init.headers,Cookie:a,Origin:server.origin},
      })});
    const participant=(await (await server.auth("session",{cookie:a,method:"GET"})).json()).user;
    assert.equal(await phasedClient.capabilities({accountId:"unrelated"}),null);
    const cap=await phasedClient.capabilities({accountId:participant.id});
    assert.equal(cap.during.scope.revision,revision);
    assert.equal(cap.before,null);
    const answer=await phasedClient.ask({phase:"during",scope:cap.during.scope,question:"When is the budget review?"});
    assert.equal(answer.excerpts[0].text,line);
  }
  const liveCapability=await (await post("capability",a,{})).json();
  assert.equal(liveCapability.mode,"fictional-review");
  assert.deepEqual(liveCapability.during,{callId:"recap-fixture-call",...scope,revision});
  assert.equal(liveCapability.retained,null);
  const asking={question:"When is the budget review?"};
  assert.equal((await post("retained-answer",a,asking)).status,404);
  assert.equal((await post("retained-draft",a,{kind:"brief"})).status,404);
  const sealed=await verified.finishFictionalRecap(callRef);
  assert.deepEqual(sealed,{tenantId:"retention-fixture",...scope,revision});
  assert.equal((await post("recap-consent",b,approval)).status,404);
  const user=(await (await server.auth("session",{cookie:b,method:"GET"})).json()).user;
  const finalized=await ledger.readFinalizedSpeech({tenantId:sealed.tenantId,accountId:user.id},sealed);
  assert.equal(finalized.segments[0].text,line);
  assert.equal((await post("recap",null,{})).status,401);
  assert.equal((await post("recap",a,{},"https://unrelated.invalid")).status,403);
  assert.equal((await post("recap",e,{})).status,404);
  assert.equal((await post("recap",a,{tenantId:sealed.tenantId})).status,400);
  for (const cookie of [a,b]) {
    const response=await post("recap",cookie,{});
    assert.equal(response.status,200);
    assert.equal(response.headers.get("Cache-Control"),"no-store");
    assert.deepEqual(await response.json(),{...scope,revision,evidence:[
      {segmentId:finalized.segments[0].segmentId,text:line},
    ]});
  }
  assert.equal((await post("retained-answer",null,asking)).status,401);
  assert.equal((await post("retained-answer",a,asking,"https://unrelated.invalid")).status,403);
  assert.equal((await post("retained-answer",e,asking)).status,404);
  assert.equal((await post("retained-answer",a,{...asking,tenantId:sealed.tenantId})).status,400);
  assert.equal((await post("retained-answer",a,{...asking,...scope,revision:revision+1})).status,404);
  assert.equal((await post("retained-answer",a,{...asking,...scope,revision,tenantId:sealed.tenantId})).status,400);
  assert.equal((await post("retained-draft",null,{kind:"brief"})).status,401);
  assert.equal((await post("retained-draft",e,{kind:"brief"})).status,404);
  assert.equal((await post("retained-draft",a,{kind:"brief"},"https://unrelated.invalid")).status,403);
  assert.equal((await post("retained-draft",a,{kind:"recap",...scope,revision:revision+1})).status,404);
  for (const [cookie,body] of [[a,{kind:"brief"}],[b,{kind:"recap",...scope,revision}]]) {
    const response=await post("retained-draft",cookie,body);
    assert.equal(response.status,200);
    assert.equal(response.headers.get("Cache-Control"),"no-store");
    const draft=await response.json();
    assert.equal(draft.status,"draft");
    assert.equal(draft.kind,body.kind);
    assert.equal(draft.sections.flatMap(s=>s.items)[0].text,line);
    assert.equal(draft.evidence[0].ref.segmentId,finalized.segments[0].segmentId);
    assert.deepEqual(draft.actions,[]);
    assert.equal(draft.saved,false);
  }
  const caps=await post("capability",b,{});
  assert.equal(caps.status,200);
  assert.equal(caps.headers.get("Cache-Control"),"no-store");
  assert.deepEqual(await caps.json(),{mode:"fictional-review",accountId:user.id,caption:null,during:null,retained:{...scope,revision}});
  assert.equal((await post("capability",null,{})).status,401);
  assert.equal((await post("capability",a,{roomId})).status,400);
  const otherCaps=await (await post("capability",e,{})).json();
  assert.equal(otherCaps.retained,null);
  assert.equal(otherCaps.during,null);
  assert.equal(vectorCalls,frontendClientPath ? 1 : 0);
  for (const [cookie,body] of [[a,asking],[b,{...asking,...scope,revision}]]) {
    const res=await post("retained-answer",cookie,body);
    assert.equal(res.status,200);
    assert.equal(res.headers.get("Cache-Control"),"no-store");
    const result=await res.json();
    assert.equal(result.status,"cited_excerpts");
    assert.equal(result.body[0].text,line);
    assert.deepEqual(result.evidence[0].ref,{type:"meetingSegment",meetingId:roomId,generation:epoch,
      revision,segmentId:finalized.segments[0].segmentId});
    assert.deepEqual(result.actions,[]);
    assert.equal(result.saved,false);
    assert.equal(result.requiresApprovalForActions,true);
  }
  assert.equal(vectorCalls,frontendClientPath ? 3 : 2);
  const absent=await post("retained-answer",a,{question:"Where is Neptune?"});
  assert.equal(absent.status,200);
  assert.deepEqual((await absent.json()).evidence,[]);
  const mutation=await post("retained-answer",a,{question:"Save the budget review"});
  assert.equal((await mutation.json()).reason,"action_requires_separate_approval");
  assert.equal((await post("recap-withdraw",e,{...scope,revision})).status,404);
  assert.equal((await post("recap-withdraw",a,{...scope,revision:revision+1})).status,404);
  if (phasedClient) {
    const participant=(await (await server.auth("session",{cookie:a,method:"GET"})).json()).user;
    const cap=await phasedClient.capabilities({accountId:participant.id});
    assert.equal(cap.during,null);
    assert.deepEqual(cap.after.scope,{...scope,revision});
    const question="When is the budget review?";
    for (const phase of ["before","after"]) {
      const args={phase,scope:cap.after.scope,question};
      const cited=await phasedClient.ask(args), draft=await phasedClient.draft(args);
      assert.equal(cited.excerpts[0].text,line);
      assert.equal(draft.status,"draft");
      assert.equal(draft.sections[0].excerpts[0].text,line);
    }
  }
  beforeVector=async()=>{
    assert.deepEqual(await (await post("recap-withdraw",a,{...scope,revision})).json(),{withdrawn:true});
  };
  assert.equal((await post("retained-answer",b,asking)).status,404);
  assert.equal((await post("retained-answer",a,asking)).status,404);
  assert.equal((await post("retained-draft",b,{kind:"brief"})).status,404);
  for (const cookie of [a,b]) assert.equal((await post("recap",cookie,{})).status,404);
  assert.equal(await ledger.readFinalizedSpeech({tenantId:sealed.tenantId,accountId:user.id},sealed),null);
});

test("isolated intentional hang-up seals only unanimously approved fictional recaps",async t=>{
  assert.throws(()=>createVideoMeetServer({}, {loopbackEndApprovedRecap:true}),/isolated fictional speech/);
  const ledger=fictionalLedger();
  const verified=createVerifiedCallConsent({ledger,findVerifiedScope:async accountIds=>({
    tenantId:"retention-hangup-review",accountIds,fictional:true,
  })});
  let announce,seal;
  const server=await testServer(t,{loopbackSpeechLedger:ledger,loopbackEndApprovedRecap:true,
    verifiedCallConsent:{...verified,async answered(call,...people){announce(await verified.answered(call,...people));},
      async finishFictionalRecap(call){const result=await verified.finishFictionalRecap(call);seal(result);return result;}}});
  const [a,b]=await Promise.all(["finish-host","finish-guest"].map(server.signup));
  const p=server.client(a),q=server.client(b);
  await Promise.all([open(p),open(q)]);
  const post=(path,cookie,body)=>fetch(server.origin+"/meeting-ai/speech/"+path,{
    method:"POST",headers:{Origin:server.origin,"Content-Type":"application/json",Cookie:cookie},body:JSON.stringify(body),
  });
  for(const unanimous of [false,true]){
    const arrive=new Promise(resolve=>{announce=resolve;});
    const sealed=new Promise(resolve=>{seal=resolve;});
    const callId=unanimous?"approved-hangup":"one-sided-hangup";
    await offered(p,q,callId);
    const {roomId}=await arrive;
    const {epoch}=await (await post("scope",a,{})).json();
    const scope={roomId,epoch};
    for(const cookie of [a,b])assert.equal((await post("consent",cookie,{...scope,granted:true})).status,200);
    const write=await post("segments",a,{...scope,streamId:"fixture",ordinal:0,text:"Fictional budget review is Friday."});
    assert.equal(write.status,200);
    const {revision}=await write.json();
    assert.equal((await post("recap-consent",a,{...scope,approveRetention:true})).status,200);
    if(unanimous)assert.equal((await post("recap-consent",b,{...scope,approveRetention:true})).status,200);
    assert.equal((await post("recap",a,{})).status,404);
    const ended=next(q,"callended");p.emit("endcall",{callId});await ended;
    const finish=await sealed;
    if(!unanimous)assert.equal(finish,null);
    else assert.equal(finish.revision,revision);
    for(const cookie of [a,b])assert.equal((await post("recap",cookie,{})).status,unanimous?200:404);
  }
});
