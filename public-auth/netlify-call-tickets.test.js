import assert from "node:assert/strict";
import {createHash,createHmac} from "node:crypto";
import {createServer} from "node:net";
import {readFile} from "node:fs/promises";
import {once} from "node:events";
import test from "node:test";
import {io as connect} from "socket.io-client";
import {createVideoMeetServer} from "./server.js";
import {configureNetlifyBatonPilot} from "./netlify-baton-runtime.js";
import {CALL_BROWSER_ORIGIN,createNetlifyCallTickets} from "./netlify-call-tickets.js";

function ticketDB(){
  const entries=new Map();
  return {
    async replace(entry){entries.set(entry.sessionKey,entry);},
    async take(hash,time){
      for(const [id,row] of entries) if(row.ticketHash===hash && row.expiresAt>time){entries.delete(id);return row;}
      return null;
    },
  };
}
const on=(socket,event)=>{
  let timeout;
  return Promise.race([
    once(socket,event),
    new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error("Timed out: "+event)),3000);}),
  ]).finally(()=>clearTimeout(timeout));
};
test("durable one-use proof: 20-second TTL, rotating ticket in a session, atomically one admission, and revocation", async()=>{
  let now=1_800_000_000_000, live=true;
  const req={headers:{cookie:"__Host-videomeet_session="+"1".repeat(64)}};
  const shared=ticketDB(), config={store:shared,session:async()=>live?{id:"fixture"}:null,canSignal:async()=>true,now:()=>now};
  const one=createNetlifyCallTickets(config), two=createNetlifyCallTickets(config);
  const first=await one.mint(req),second=await two.mint(req);
  assert.equal(first.status,200);
  assert.equal(second.expiresAt,now+20_000);
  assert.equal(await one.consume(first.ticket),null);
  assert.equal((await Promise.all([one.consume(second.ticket),two.consume(second.ticket)])).filter(Boolean).length,1);
  const short=await one.mint(req);now+=20_000;
  assert.equal(await two.consume(short.ticket),null);
  const last=await one.mint(req);live=false;
  assert.equal(await two.consume(last.ticket),null);
});
test("signed Netlify-only consent; cookie-free direct websocket; two-way fictional signaling, replay/URL rejection, and revocation",async t=>{
  const pending=createServer().listen(0,"127.0.0.1");await once(pending,"listening");
  const port=pending.address().port;await new Promise(resolve=>pending.close(resolve));
  const base="http://127.0.0.1:"+port;
  const netlifyProxy={origin:CALL_BROWSER_ORIGIN, signedSiteUrl:CALL_BROWSER_ORIGIN,upstreamHost:"127.0.0.1:"+port,
    siteId:"00000000-0000-4000-8000-000000000001",secret:"fictional-netlify-signing-secret-not-real"};
  const sessions=new Map(), seats=new Map(), socketClients=[];
  const tokens=["a".repeat(64),"b".repeat(64),"c".repeat(64)];
  const hash=x=>createHash("sha256").update(x).digest("hex");
  const ticketStore=ticketDB();
  let clock=Date.now();
  const authStore={
    session:async key=>sessions.get(key)??null,close:async()=>{},deleteAccount:async()=>true,
    openPublicSocketTicketStore:async()=>ticketStore,
    openPublicRelayLedger:async()=>({
      async reserve({userId,slots,holdMs}) {
        if (seats.has(userId)||seats.size>=slots) return false;
        seats.set(userId,clock+holdMs);return true;
      },
    }),
  };
  for(const [i,token] of tokens.entries())sessions.set(hash(token),{id:"fixture-"+i,username:"fictional-"+i});
  const cfg={auth:{secure:true,origin:"https://"+netlifyProxy.upstreamHost,mongoMode:"public",publicSignup:true},netlifyProxy};
  const project="p_review-fictional.1";
  const env={
    VIDEOMEET_PUBLIC_CALL_PILOT:"true",VIDEOMEET_PUBLIC_RELAY_FREE_ISOLATED:"true",
    VIDEOMEET_PUBLIC_RELAY_PROVIDER:"baton",VIDEOMEET_PUBLIC_RELAY_BATON_PROJECT:project,
    VIDEOMEET_PUBLIC_RELAY_BATON_SECRET:"synthetic-only-local-signing-fixture",
    VIDEOMEET_PUBLIC_RELAY_BATON_APPROVED_PUBLIC_NOCARD:"true",VIDEOMEET_PUBLIC_RELAY_ACTIVE_CUTOFF_VERIFIED:"true",
    VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT:JSON.stringify({project,plan:"FREE",limitBytes:100_000_000_000,usedBytes:1000,observedAt:clock}),
  };
  assert.equal(await configureNetlifyBatonPilot({env:{},config:cfg,authStore}),null);
  await assert.rejects(configureNetlifyBatonPilot({env,config:{auth:cfg.auth},authStore}),/canonical/);
  const netlifyCallPilot=await configureNetlifyBatonPilot({env,config:cfg,authStore,now:()=>clock});
  const runtime=createVideoMeetServer(cfg,{authStore,netlifyCallPilot,publicMeetingLive:{enabled:true,
    rehearsalIds:new Set(["fixture-0","fixture-1"])},sessionSweepMs:20,now:()=>clock});
  runtime.server.listen(port,"127.0.0.1");await once(runtime.server,"listening");
  t.after(async()=>{for(const client of socketClients)client.disconnect();await runtime.close();});
  const part=x=>Buffer.from(JSON.stringify(x)).toString("base64url");
  const jd=part({alg:"HS256"})+"."+part({iss:"netlify",netlify_id:netlifyProxy.siteId,deploy_context:"production",
    site_url:netlifyProxy.signedSiteUrl,exp:Math.floor(Date.now()/1000)+60});
  const jwt=jd+"."+createHmac("sha256",netlifyProxy.secret).update(jd).digest("base64url");
  const proxyHeaders={Origin:CALL_BROWSER_ORIGIN,"Sec-Fetch-Site":"same-origin","X-NF-Sign":jwt};
  const consent={"X-VideoMeet-Live-Consent":"yes"};
  const cookie=i=>({Cookie:"__Host-videomeet_session="+tokens[i]});
  const post=(path,headers)=>fetch(base+"/netlify/videomeet/"+path,{method:"POST",headers});
  const config=await (await fetch(base+"/netlify/videomeet/config",{headers:proxyHeaders})).json();
  assert.equal(config.callMode,"public-pilot");assert.equal(config.signupEnabled,true);
  assert.equal(config.meetingAI,undefined);
  assert.equal((await post("socket-ticket",{...proxyHeaders,...consent})).status,401);
  assert.equal((await post("socket-ticket",{...cookie(0),...consent})).status,403);
  assert.equal((await post("socket-ticket",{...proxyHeaders,...cookie(0)})).status,403);
  assert.equal((await post("socket-ticket",{...proxyHeaders,...cookie(0),...consent})).status,403);
  const proofs=[], turnUsers=[], leaseEnds=[];
  // Opt-in paired source smoke: adapt the local signed proxy fixture at the
  // transport boundary, but execute the actual frontend validator/client.
  const browserFixture=process.env.VIDEOMEET_LOCAL_FRONTEND_CALL_CLIENT;
  const browserClient=browserFixture ? (await import("data:text/javascript;base64,"+
    (await readFile(browserFixture)).toString("base64"))).createPublicCallClient : null;
  for(const i of [0,1]){
    if (i===1) clock+=5000; // Stagger actual leases: the first seat expires sooner.
    if (browserClient) {
      const client=browserClient((url,options)=>{
        assert.match(url,/^\/videomeet\/(?:relay|socket-ticket)$/);
        assert.equal(options.credentials,"same-origin");
        assert.equal(options.redirect,"error");
        assert.equal(options.headers["X-VideoMeet-Live-Consent"],"yes");
        return fetch(base+"/netlify"+url,{...options,headers:{...proxyHeaders,...cookie(i),...options.headers}});
      },()=>clock);
      const relay=await client.prepareRelay();
      turnUsers.push(relay.relayConfig.iceServers[0].username);
      leaseEnds.push(relay.expiresAt);
      proofs.push(await client.getSocketTicket());
    } else {
      const relay=await post("relay",{...proxyHeaders,...cookie(i),...consent});
      assert.equal(relay.status,200);
      const {relayConfig,expiresAt}=await relay.json();
      leaseEnds.push(expiresAt);
      assert.equal(relayConfig.iceTransportPolicy,"relay");
      turnUsers.push(relayConfig.iceServers[0].username);
      const proof=await post("socket-ticket",{...proxyHeaders,...cookie(i),...consent});
      assert.equal(proof.status,200);assert.equal(proof.headers.get("cache-control"),"no-store");
      proofs.push((await proof.json()).ticket);
    }
  }
  assert.notEqual(turnUsers[0],turnUsers[1]);
  assert.ok(Number.isSafeInteger(leaseEnds[0]) && leaseEnds[0]<leaseEnds[1]);
  const third=await post("relay",{...proxyHeaders,...cookie(2),...consent});
  assert.equal(third.status,429);
  assert.equal((await third.json()).code,"pilot_at_capacity");
  const client=(ticket,origin=CALL_BROWSER_ORIGIN,query)=> {
    const sock=connect(base,{autoConnect:false,reconnection:false,transports:["websocket"],extraHeaders:{Origin:origin},
      forceNew:true,auth:{ticket},...(query?{query}:{})});
    socketClients.push(sock);return sock;
  };
  const a=client(proofs[0]),b=client(proofs[1]);
  for(const invalid of [client(proofs[0],"https://other.invalid"),client(proofs[0],CALL_BROWSER_ORIGIN,{ticket:proofs[0]})]){
    const refused=on(invalid,"connect_error");invalid.connect();await refused;
  }
  const joined=[a,b].map(c=>on(c,"connect"));a.connect();b.connect();await Promise.all(joined);
  const replay=client(proofs[0]);const replayDenied=on(replay,"connect_error");replay.connect();await replayDenied;
  const meetingModule=process.env.VIDEOMEET_LOCAL_FRONTEND_AI_CLIENT;
  const frontendAI=meetingModule?(await import("data:text/javascript;base64,"+
    (await readFile(meetingModule)).toString("base64"))).createPublicMeetingAIClient:null;
  const meetingAI=i=>frontendAI?.((path,opts)=>{
    assert.match(path,/^\/meeting-ai\/(?:call|call-consent|call-speech)$/);
    assert.equal(opts.credentials,"same-origin");
    assert.equal(opts.redirect,"error");
    assert.equal(opts.cache,"no-store");
    return fetch(base+"/netlify"+path,{...opts,headers:{...proxyHeaders,...cookie(i),...opts.headers}});
  },()=>clock);
  const readCall=(i,headers=proxyHeaders)=>fetch(base+"/netlify/meeting-ai/call",{headers:{...headers,...cookie(i)}});
  const choose=(i,data)=>fetch(base+"/netlify/meeting-ai/call-consent",{method:"POST",
    headers:{...proxyHeaders,...cookie(i),"Content-Type":"application/json"},body:JSON.stringify(data)});
  assert.equal((await readCall(0,{})).status,403);
  assert.equal((await readCall(0)).status,404);
  const actor={accountId:"fixture-0",sessionKey:hash(tokens[0])};
  const altToken="d".repeat(64);
  sessions.set(hash(altToken),{id:"fixture-0",username:"fictional-0"});
  let priorRoom;
  async function call(caller,callee,callId){
    const offered=on(callee,"calluser");
    const ok=await caller.timeout(1500).emitWithAck("calluser",{userToCall:callee.id,signalData:{type:"offer"},callId,
      expiresAt:leaseEnds[1]+1000});
    assert.deepEqual(ok,{ok:true,expiresAt:leaseEnds[0]});
    const [notice]=await offered;
    assert.equal((await readCall(0)).status,404);
    assert.equal(notice.callId,callId);assert.equal(notice.expiresAt,leaseEnds[0]);
    const accepted=on(caller,"callaccepted");
    callee.emit("answercall",{callId,signal:{type:"answer"},expiresAt:leaseEnds[1]+2000});
    assert.deepEqual((await accepted)[0],{callId,signal:{type:"answer"},expiresAt:leaseEnds[0]});
    const [left,right]=await Promise.all([readCall(0),readCall(1)]).then(rs=>Promise.all(rs.map(r=>r.json())));
    assert.equal(left.roomId,right.roomId);
    if(frontendAI)assert.deepEqual(await meetingAI(0).read(),left);
    assert.notEqual(left.roomId,callId);
    if(priorRoom)assert.notEqual(left.roomId,priorRoom);
    assert.equal(left.expiresAt,leaseEnds[0]);
    assert.equal(left.optedIn,false);
    assert.equal(left.bothOptedIn,false);
    assert.equal((await readCall(2)).status,401);
    const otherSession=await fetch(base+"/netlify/meeting-ai/call",{headers:{...proxyHeaders,
      Cookie:"__Host-videomeet_session="+altToken}});
    assert.equal(otherSession.status,404);
    const opt={roomId:left.roomId,optedIn:true,consentVersion:left.consentVersion};
    if(priorRoom)assert.equal((await choose(0,{...opt,roomId:priorRoom})).status,409);
    assert.equal((await choose(0,{...opt,accountId:"fixture-1"})).status,400);
    assert.equal((await choose(2,opt)).status,401);
    if(frontendAI)assert.equal((await meetingAI(0).consent(left,true)).optedIn,true);
    else assert.equal((await choose(0,opt)).status,200);
    assert.equal(await runtime.publicCallScope.authorize(actor,left.roomId),null);
    assert.equal((await choose(1,opt)).status,200);
    const speech=(i,data)=>fetch(base+"/netlify/meeting-ai/call-speech",{method:"POST",
      headers:{...proxyHeaders,...cookie(i),"Content-Type":"application/json"},
      body:JSON.stringify({roomId:left.roomId,...data})});
    const line={operation:"confirm",consentVersion:1,clientLineId:"line-1",text:"Do not send the signed copy before Friday."};
    const ask={operation:"ask",consentVersion:1,question:"When should we send the signed copy?"};
    assert.equal((await speech(2,line)).status,401);
    assert.equal((await speech(0,{...line,speakerId:"fixture-1"})).status,400);
    const saved=await (await speech(0,line)).json();
    assert.equal(typeof saved.segmentId,"string");
    assert.deepEqual(await (await speech(0,line)).json(),saved);
    assert.equal((await speech(0,{...line,text:"Send it on Monday."})).status,409);
    if(frontendAI){
      const a=meetingAI(0), b=meetingAI(1);
      const [aState,bState]=await Promise.all([a.read(),b.read()]);
      assert.deepEqual(await a.confirmLine(aState,line.clientLineId,line.text),saved);
      assert.equal((await b.ask(bState,ask.question)).evidence[0].ref.segmentId,saved.segmentId);
    }
    const cited=await (await speech(1,ask)).json();
    assert.equal(cited.body[0].text,line.text);
    assert.equal(cited.evidence[0].ref.segmentId,saved.segmentId);
    const fence=await runtime.publicCallScope.authorize(actor,left.roomId);
    assert.equal(fence.current(),true);
    assert.equal((await choose(1,{...opt,optedIn:false})).status,200);
    assert.equal(fence.current(),false);
    assert.equal((await choose(1,opt)).status,409);
    const resetHost=await (await readCall(0)).json();
    assert.equal(resetHost.optedIn,false);
    assert.equal((await choose(0,{...opt,consentVersion:resetHost.consentVersion})).status,200);
    const fresh=await (await readCall(1)).json();
    assert.equal((await choose(1,{...opt,consentVersion:fresh.consentVersion})).status,200);
    assert.equal(fence.current(),false);
    assert.equal((await speech(0,line)).status,409);
    assert.equal((await speech(1,ask)).status,409);
    const resumed=await (await readCall(1)).json();
    const gone=await (await speech(1,{...ask,consentVersion:resumed.consentVersion})).json();
    assert.equal(gone.status,"no_answer");
    const current=await runtime.publicCallScope.authorize(actor,left.roomId);
    const ended=on(callee,"callended");caller.emit("endcall",{callId});await ended;
    assert.equal(current.current(),false);
    assert.equal((await readCall(0)).status,404);
    if(frontendAI)assert.equal(await meetingAI(0).read(),null);
    priorRoom=left.roomId;
  }
  await call(a,b,"fixture1");await call(b,a,"fixture2");
  const cut=on(a,"disconnect");sessions.delete(hash(tokens[0]));await cut;
  assert.equal(b.connected,true);
  const leaseCut=on(b,"disconnect");clock+=12*60_000;await leaseCut;
  const stalePart=part({iss:"netlify",netlify_id:netlifyProxy.siteId,deploy_context:"production",
    site_url:netlifyProxy.signedSiteUrl,exp:Math.floor(clock/1000)+60});
  const staleJwt=part({alg:"HS256"})+"."+stalePart;
  const staleHeaders={...proxyHeaders,"X-NF-Sign":staleJwt+"."+createHmac("sha256",netlifyProxy.secret).update(staleJwt).digest("base64url")};
  const stale=await (await fetch(base+"/netlify/videomeet/config",{headers:staleHeaders})).json();
  assert.equal(stale.callMode,"off");assert.equal(stale.signupEnabled,true);
});
