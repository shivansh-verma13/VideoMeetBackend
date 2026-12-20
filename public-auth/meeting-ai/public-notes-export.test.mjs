import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import {createPublicNotesExport} from "./public-notes-export.mjs";
import {signedPost,readPath,notesOrigin} from "./public-notes-transport.mjs";

test("public Notes export requires exact retained owner revision and authenticated service read",async t=>{
  const prepareKey="a".repeat(64),readKey="b".repeat(64);
  const env={VIDEOMEET_PUBLIC_NOTES_EXPORT:"true",VIDEOMEET_NOTES_PREPARE_KEY:prepareKey,VIDEOMEET_NOTES_READ_KEY:readKey};
  const roomId="a".repeat(36),epoch="b".repeat(36),revision=1,owner="fictional-owner";
  const proof="x".repeat(43),expiresAt=Date.now()+60000;
  let revoked=false;
  const history={readOwnerFinalizedSpeech:(actor,scope)=>!revoked&&actor.accountId===owner&&scope.roomId===roomId&&scope.epoch===epoch&&scope.revision===revision?
    {expiresAt,segments:[{segmentId:"fictional-line",text:"We chose blue."}]}:null};
  const sessionUser=req=>({id:req.headers["x-fixture-user"]});
  assert.equal(createPublicNotesExport({env:{},history,sessionUser}),null);
  const bridge=createPublicNotesExport({env,history,sessionUser,fetcher:async()=>Response.json({proof,consentUrl:notesOrigin+"/export/meeting",expiresAt})});
  const app=express();app.use(bridge.readRouter);app.use(bridge.router);
  const server=app.listen(0,"127.0.0.1");t.after(()=>server.close());
  await new Promise(resolve=>server.once("listening",resolve));
  const origin="http://127.0.0.1:"+server.address().port;
  const browser=(id,rev=revision)=>fetch(origin+"/history-export",{method:"POST",headers:{"content-type":"application/json","x-fixture-user":id},body:JSON.stringify({roomId,epoch,revision:rev})});
  assert.equal((await browser("outsider")).status,404);
  assert.equal((await browser(owner,2)).status,404);
  assert.equal((await browser(owner)).status,200);
  const payload={owner,proposalId:[roomId,epoch,revision].join("_")};
  assert.equal(await signedPost(origin,readPath,prepareKey,payload),null);
  const approved=await signedPost(origin,readPath,readKey,payload);
  assert.equal(approved.body,"We chose blue.");
  revoked=true;
  assert.equal(await signedPost(origin,readPath,readKey,payload),null);
  assert.equal((await browser(owner)).status,404);
});
