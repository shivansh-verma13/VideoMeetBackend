import assert from "node:assert/strict";
import test from "node:test";
import {createHash,randomBytes} from "node:crypto";
import {createNotesPopupSession,notesOrigin} from "./popup-session.mjs";

const videoOrigin="https://videomeet-ai-staging.onrender.com";
const time=Date.now();
const proposalId=createHash("sha256").update("fictional review").digest("hex");
const opted={proposalId,approved:true,optedIn:true,deadline:time+120_000};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness(options={}){
  let clock=time,resolve;const pending=new Promise(done=>{resolve=done;});
  const listeners=new Set(),opens=[],out=[],events=[];
  const proof=randomBytes(32).toString("base64url");
  const popup={closed:false,postMessage:(...args)=>out.push(args),close(){this.closed=true;}};
  const view={location:{origin:options.origin??videoOrigin},open(...args){opens.push(args);return options.blocked?null:popup;},
    addEventListener:(_,handler)=>listeners.add(handler),removeEventListener:(_,handler)=>listeners.delete(handler)};
  const session=createNotesPopupSession({view,prepare:()=>pending,notify:state=>events.push(state),now:()=>clock});
  function receive(data,source=popup,origin=notesOrigin){
    for(const listener of [...listeners])listener({data,source,origin});
  }
  return {session,opens,out,events,proof,popup,receive,advance:ms=>{clock=time+ms;},reply:extra=>resolve({
    fictionalHandoffAvailable:true,saved:false,preparation:{proof,consentUrl:notesOrigin+"/export/meeting",expiresAt:time+60_000,...extra},
  })};
}
test("without exact sender origin, explicit opt-in, expiry and a browser popup there is no handoff",t=>{
  for(const [options,state] of [[{origin:"https://wrong.example"},opted],[{},{}],[{}, {...opted,approved:false}],
    [{},{...opted,optedIn:false}],[{},{...opted,deadline:time}],[{blocked:true},opted]]){
    const f=harness(options);t.after(()=>f.session.stop());
    assert.equal(f.session.start(state),false);assert.deepEqual(f.out,[]);
  }
});
test("exact popup ready and source are required; once-only proof delivery and attribution",async t=>{
  const f=harness();t.after(()=>f.session.stop());
  assert.equal(f.session.start(opted),true);
  assert.deepEqual(f.opens,[[notesOrigin+"/export/meeting","_blank","popup"]]);
  f.receive({type:"notes-export:ready"},f.popup,"https://wrong.example");
  f.receive({type:"notes-export:ready"},{...f.popup});
  f.receive({type:"notes-export:result",outcome:"saved"});
  f.reply();await tick();assert.deepEqual(f.out,[]);
  f.receive({type:"notes-export:ready"});
  f.receive({type:"notes-export:ready"});
  assert.deepEqual(f.out,[[{type:"notes-export:request",proof:f.proof},notesOrigin]]);
  f.receive({type:"notes-export:result",outcome:"saved"},{...f.popup});
  assert.deepEqual(f.events,["waiting","delivered"]);
  f.receive({type:"notes-export:result",outcome:"saved"});
  assert.deepEqual(f.events,["waiting","delivered","saved"]);
  assert.equal(f.popup.closed,false);
});
test("wrong target, stale proof and cancellation cannot send proof",async t=>{
  for(const change of [{consentUrl:"https://wrong.example/export/meeting"},{expiresAt:time-1},{expiresAt:opted.deadline+1}]){
    const f=harness();t.after(()=>f.session.stop());
    f.session.start(opted);
    f.receive({type:"notes-export:ready"});
    f.reply(change);await tick();
    assert.deepEqual(f.out,[]);assert.equal(f.popup.closed,true);
  }
  const f=harness();t.after(()=>f.session.stop());
  f.session.start(opted);f.reply();await tick();f.advance(60_000);
  f.receive({type:"notes-export:ready"});assert.deepEqual(f.out,[]);
  const stop=harness();stop.session.start(opted);
  stop.receive({type:"notes-export:ready"});stop.session.stop();stop.reply();await tick();
  assert.deepEqual(stop.out,[]);assert.equal(stop.popup.closed,true);
});
