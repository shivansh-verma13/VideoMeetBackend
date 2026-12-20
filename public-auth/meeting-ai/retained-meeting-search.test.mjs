import test from "node:test";
import assert from "node:assert/strict";
import {scopeReviewedMongo} from "./scoped-reviewed-mongo.mjs";
import {createConsentLedger} from "./private-reviewed-consent-ledger.mjs";
import {createVerifiedCallConsent} from "./private-reviewed-call-consent.mjs";
import {createReviewedSpeechRoutes} from "./reviewed-speech-routes.mjs";
import {createRetainedMeetingSearch} from "./retained-meeting-search.mjs";

const tenantId="private-reviewed-video-fixture",accountId="guest";
const question="Who is responsible for the scan code by the entrance?";
const correct="Inez owns the gallery QR sign.";
const earlier={roomId:"earlier",epoch:"epoch-earlier",revision:4};
const latest={roomId:"latest",epoch:"epoch-latest",revision:4};
const ref=roomId=>({type:"meetingSegment",meetingId:roomId,generation:"epoch-"+roomId,revision:4,segmentId:"exact"});
function build(){
  let now=100;
  const entries=[
    {roomId:"earlier",expiresAt:3000,text:correct},
    {roomId:"latest",expiresAt:4000,text:"Catering will have sandwiches and tea."},
    {roomId:"unshared",expiresAt:5000,text:"Dev owns the gallery QR sign.",roster:["host","other"]},
    {roomId:"other-tenant",expiresAt:6000,text:"Eli owns the gallery QR sign.",tenant:"foreign"},
    {roomId:"expired",expiresAt:50,text:"Jodie owns the gallery QR sign."},
    {roomId:"provisional",expiresAt:7000,text:"Sam owns the gallery QR sign.",sealed:false},
  ].map(({roomId,expiresAt,text,tenant=tenantId,roster=[accountId,"host"],sealed=true})=>({
    _id:JSON.stringify([tenant,roomId]),tenantId:tenant,roomId,epoch:"epoch-"+roomId,
    active:false,roster,version:1,finalized:{expiresAt,fictionalOwnerId:sealed?"host":null,
      revision:4,segments:[{segmentId:"exact",speakerId:"host",text,startMs:0,endMs:500}]},
  }));
  let capReads=0,afterReads=()=>{};
  const queries=[];
  const match=(query,options={})=>{
    const entriesMatched=entries.filter(row=>Object.entries(query).every(([key,expected])=>{
      const actual=key.split(".").reduce((x,k)=>x?.[k],row);
      if(expected?.$gt!==undefined)return actual>expected.$gt;
      if(expected?.$type)return typeof actual===expected.$type;
      return Array.isArray(actual)?actual.includes(expected):actual===expected;
    }));
    if(options.sort)entriesMatched.sort((a,b)=>b.finalized.expiresAt-a.finalized.expiresAt||a._id.localeCompare(b._id));
    return entriesMatched.slice(0,options.limit??Infinity).map(row=>{
      const copy=structuredClone(row);
      if(options.projection)delete copy.finalized.segments;
      return copy;
    });
  };
  const mongo={
    find:(query,options)=>{queries.push({query,options});return{toArray:async()=>match(query,options)};},
    async findOne(query,options){const row=match(query,options)[0]??null;
      if(!options?.projection && row?.roomId==="earlier"){capReads++;afterReads(capReads);}
      return row;},
    async replaceOne(query,next){
      const index=entries.findIndex(row=>row._id===query._id&&row.version===query.version);
      if(index<0)return {modifiedCount:0};entries[index]=next;return {modifiedCount:1};
    },
  };
  const fresh=()=>createConsentLedger(scopeReviewedMongo(mongo,tenantId),{now:()=>now});
  const ledger=fresh();
  const bridge=createVerifiedCallConsent({ledger,findVerifiedScope:async()=>null,now:()=>now});
  const routes=createReviewedSpeechRoutes({ledger,verifiedCallConsent:bridge,reviewedOnly:true,
    observedIngress:req=>req.accepted===true,sessionUser:req=>req.user,
    admission:{admit:(_req,user)=>user?.id===accountId},
    retainedSearch:{principalFor:user=>({tenantId,accountId:user.id})}});
  const post=async(body,overrides={})=>{
    const out={};
    await routes.retainedAnswer({body,accepted:true,user:{id:accountId},...overrides},{
      setHeader:(k,v)=>out[k]=v,status:n=>{out.status=n;return{json:body=>{out.body=body;}};},
    });
    return out;
  };
  return {post,queries,fresh,ledger,expireAt:v=>now=v,onEarlierRead:f=>afterReads=f};
}

test("prep handler cites the older authorized revision, but explicit recap stays in its own meeting",async()=>{
  const f=build(), answer=await f.post({question});
  assert.equal(answer.status,200);assert.equal(answer["Cache-Control"],"no-store");
  assert.deepEqual(answer.body.body.map(x=>x.text),[correct]);
  assert.deepEqual(answer.body.evidence.map(x=>x.ref),[ref("earlier")]);
  assert.equal((await f.post({...latest,question})).body.status,"no_answer");
  assert.deepEqual((await f.post({...earlier,question})).body.evidence.map(x=>x.ref),[ref("earlier")]);
  assert.equal((await f.post({question:"Which launch date was approved?"})).body.status,"no_answer");
  assert.equal((await f.post({question},{user:null})).status,404);
  assert.equal((await f.post({question},{accepted:false})).status,404);
  assert.equal((await f.post({question,roomIds:["unshared"]})).status,400);
  const {query,options}=f.queries[0];
  assert.equal(query.tenantId,tenantId);assert.equal(query.roster,accountId);
  assert.equal(options.limit,6);assert.equal(options.projection["finalized.segments"],undefined);
});

test("retained withdrawal and expiry still deny an old quote after restart",async()=>{
  const f=build(),principal={tenantId,accountId};
  assert(await f.fresh().withdrawPostCallRecap(principal,earlier));
  assert.equal((await f.post({question})).body.status,"no_answer");
  const newSession=build();
  newSession.onEarlierRead(n=>{if(n===2)newSession.expireAt(3000);});
  assert.equal((await newSession.post({question})).body.status,"no_answer");
});

test("optional hybrid receives exact scopes; old, foreign, and unshared suggestions cannot be used",async()=>{
  const f=build();
  let saw=false;
  const ask=createRetainedMeetingSearch(f.ledger,{hybrid:{dimension:2,embedLocal:async()=>[1,0],
    async vector(_actor,args){
      assert.deepEqual(args.scopes,[latest,earlier]);saw=true;
      return [{ref:ref("unshared"),score:.99},{ref:ref("other-tenant"),score:.99},
        {ref:{...ref("earlier"),revision:3},score:.99},{ref:ref("earlier"),score:.86}];
    }}});
  assert.deepEqual((await ask({tenantId,accountId},question)).evidence.map(x=>x.ref),[ref("earlier")]);
  assert(saw);
  const broken=createRetainedMeetingSearch(f.ledger,{hybrid:{dimension:2,embedLocal:async()=>[1,0],
    async vector(){throw Error("offline");}}});
  await assert.rejects(()=>broken({tenantId,accountId},question),/Scoped vector search unavailable/);
});
