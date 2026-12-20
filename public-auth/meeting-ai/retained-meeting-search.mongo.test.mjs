import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {MongoClient} from "mongodb";
import {scopeReviewedMongo} from "./scoped-reviewed-mongo.mjs";
import {createConsentLedger} from "./private-reviewed-consent-ledger.mjs";
import {createRetainedMeetingSearch} from "./retained-meeting-search.mjs";

const bin=process.env.REVIEW_TEST_MONGOD;
test("Mongo persists prep evidence across reopening; no unshared, foreign or revoked quote escapes",{
  skip:!bin,timeout:15000,
},async t=>{
  assert.equal(createHash("sha256").update(await readFile(bin)).digest("hex"),
    "5ee5c536934772df116ec29ba7a4827349fa447713f94d89ba68101b76038014");
  assert.deepEqual((await readFile("/proc/net/dev","utf8")).trim().split("\n").slice(2)
    .map(l=>l.split(":")[0].trim()),["lo"]);
  const dir=await mkdtemp(tmpdir()+"/vm-retained-mongo-");
  const socket=createServer().listen(0,"127.0.0.1");await once(socket,"listening");
  const {port}=socket.address();await new Promise(resolve=>socket.close(resolve));
  const child=spawn(bin,["--bind_ip","127.0.0.1","--port",String(port),"--dbpath",dir,"--nounixsocket"],
    {stdio:["ignore","pipe","ignore"]});
  t.after(async()=>{if(child.exitCode===null){const closed=once(child,"exit");child.kill();await closed;}await rm(dir,{recursive:true});});
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error("Local database did not start")),6500);
    child.once("error",e=>{clearTimeout(timer);reject(e);});
    child.once("exit",()=>{clearTimeout(timer);reject(Error("Local database stopped"));});
    child.stdout.on("data",chunk=>{if(String(chunk).includes("Waiting for connections")){clearTimeout(timer);resolve();}});
  });
  const mongo=await new MongoClient("mongodb://127.0.0.1:"+port,{serverSelectionTimeoutMS:2000}).connect();
  t.after(()=>mongo.close());
  const collection=mongo.db("fictional_acceptance").collection("reviewed");
  const now=()=>1800000000000;
  const actor={tenantId:"meeting_review",accountId:"guest"};
  const host="host";
  const seed=(roomId,text,{tenantId=actor.tenantId,roster=[actor.accountId,host],expiresAt=now()+60000}={})=>({
    _id:JSON.stringify([tenantId,roomId]),tenantId,roomId,epoch:"epoch-"+roomId,roster,version:0,active:false,
    finalized:{revision:1,fictionalOwnerId:host,expiresAt,segments:[{segmentId:"line",speakerId:host,text,startMs:0,endMs:500}]}
  });
  await collection.insertMany([
    seed("older","Inez owns the gallery QR sign."),
    seed("latest","Catering will bring tea.",{expiresAt:now()+90000}),
    seed("unshared","Dev owns the gallery QR sign.",{roster:[host,"other"]}),
    seed("foreign","Eli owns the gallery QR sign.",{tenantId:"foreign"}),
    seed("stale","Mina owns the gallery QR sign.",{expiresAt:now()-1}),
  ]);
  const open=()=>createConsentLedger(scopeReviewedMongo(collection,actor.tenantId),{now});
  const q="Who is responsible for the scan code by the entrance?";
  const release=await createRetainedMeetingSearch(open())(actor,q);
  assert.equal(release.body[0].text,"Inez owns the gallery QR sign.");
  assert.equal(release.evidence[0].ref.meetingId,"older");
  assert.equal(release.evidence.length,1);
  assert(await open().withdrawPostCallRecap(actor,{roomId:"older",epoch:"epoch-older"}));
  assert.equal((await createRetainedMeetingSearch(open())(actor,q)).status,"no_answer");
});
