import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {spawn} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {MongoClient} from "mongodb";
import {createPublicReviewedHistory} from "./public-reviewed-history.mjs";
import {createRetainedMeetingSearch} from "./retained-meeting-search.mjs";

const bin=process.env.REVIEW_TEST_MONGOD;
test("Public reviewed history survives a fresh connection; exact approval and revocation are enforced",{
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
  const uri="mongodb://127.0.0.1:"+port;
  const first=await new MongoClient(uri,{serverSelectionTimeoutMS:2000}).connect();
  t.after(()=>first.close());
  const fixture=c=>c.db("fictional_acceptance").collection("public_reviewed");
  const tenantId="public-videomeet",owner={tenantId,accountId:"owner"},guest={tenantId,accountId:"guest"};
  let clock=Date.now()+3600000;
  const open=c=>createPublicReviewedHistory({enabled:true,collection:fixture(c),now:()=>clock,retentionMs:1000});
  assert.equal(createPublicReviewedHistory({collection:fixture(first)}),null);
  const st=open(first);await st.ensureIndexes();
  const receipt=(roomId,text,participantIds=["owner","guest"],closedAt=clock-10)=>({
    tenantId,roomId,epoch:"epoch-"+roomId,revision:1,ownerId:"owner",closedAt,participantIds,
    approvals:participantIds.map(accountId=>({accountId,epoch:"epoch-"+roomId,revision:1})),
    segments:[{segmentId:"line-"+roomId,speakerId:"owner",text}],
  });
  const original=receipt("older","Inez owns the gallery QR sign.");
  assert.equal(await st.persistClosed({...original,approvals:original.approvals.slice(0,1)}),null);
  const saved=await st.persistClosed(original);assert.equal(saved.roomId,"older");
  assert.deepEqual(await st.persistClosed(original),saved);
  await st.persistClosed(receipt("latest","Catering will bring tea.",["owner","guest"],clock-1));
  await st.persistClosed(receipt("unshared","Dev owns the gallery QR sign.",["owner","outsider"]));
  await first.close();
  const second=await new MongoClient(uri,{serverSelectionTimeoutMS:2000}).connect();
  t.after(()=>second.close());
  const reopened=open(second),question="Who is responsible for the scan code by the entrance?";
  const found=await createRetainedMeetingSearch(reopened)(guest,question);
  assert.deepEqual(found.body.map(x=>x.text),["Inez owns the gallery QR sign."]);
  assert.deepEqual(found.evidence.map(x=>x.ref.meetingId),["older"]);
  assert.equal(await reopened.readOwnerFinalizedSpeech(guest,saved),null);
  assert.equal((await reopened.readOwnerFinalizedSpeech(owner,saved)).segments[0].text,original.segments[0].text);
  assert.equal(await reopened.revoke({...guest,accountId:"outsider"},saved),false);
  assert.equal(await reopened.revoke(guest,saved),true);
  assert.equal(await reopened.persistClosed(original),null);
  assert.equal((await createRetainedMeetingSearch(reopened)(guest,question)).status,"no_answer");
  const tombstone=await fixture(second).findOne({roomId:"older"});
  assert.equal(tombstone.state,"revoked");assert.equal("segments" in tombstone,false);
  assert.equal("receiptDigest" in tombstone,false);
  const ttl=(await fixture(second).listIndexes().toArray()).find(x=>x.name==="public_reviewed_history_expiry_v1");
  assert.equal(ttl.expireAfterSeconds,0);
  clock+=1001;
  assert.deepEqual(await reopened.locateRecentReviewedMeetings(guest),[]);
  assert.equal(await reopened.persistClosed(original),null);
});
