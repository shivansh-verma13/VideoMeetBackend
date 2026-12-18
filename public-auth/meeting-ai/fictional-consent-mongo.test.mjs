import assert from "node:assert/strict";
import test from "node:test";
import {createConsentLedger} from "./consent-ledger.mjs";
import {createVerifiedCallConsent} from "./verified-call-consent.mjs";
import {createRetainedDraftComposer} from "./retained-draft-composer.mjs";
import {openFictionalMongoConsentCollection,STAGING_LEDGER_DB} from "./fictional-consent-mongo.mjs";
import {openMongoFictionalExportApprovals} from "./fictional-export-approval-mongo.mjs";

test("fictional ledger refuses any other database before touching MongoDB",async()=>{
  await assert.rejects(openFictionalMongoConsentCollection({}, {database:"videomeet"}),/Invalid isolated/);
});

// Run only against a fresh disposable loopback replica set explicitly started
// for this test. Never accept a credential, external URL or arbitrary database.
const port=process.env.VIDEOMEET_MONGO_FIXTURE_PORT;
test("Mongo replica set: reviewed recap survives new clients; withdrawal wins across workers",
  {skip:!port},async t=>{
  assert.match(port,/^37[0-9]{3}$/);
  const {MongoClient}=await import("mongodb");
  const url=`mongodb://127.0.0.1:${port}/?replicaSet=vmfixture&directConnection=true`;
  const client=()=>new MongoClient(url,{serverSelectionTimeoutMS:5000});
  const writer=client(), reader=client();
  t.after(async()=>{await Promise.all([writer.close(),reader.close()]);});
  const now=Date.now, options={database:STAGING_LEDGER_DB,now};
  const tenantId="fixture", owner="fixture-owner", guest="fixture-guest";
  const principal=accountId=>({tenantId,accountId});
  const scope=async accountIds=>({tenantId,accountIds,fictional:true});
  const bridgeFor=ledger=>createVerifiedCallConsent({ledger,now,findVerifiedScope:scope});
  const ledgerFor=async db=>createConsentLedger(await openFictionalMongoConsentCollection(db,options),
    {now,requireSpeakerReview:true});
  const approvalsFor=(client,bridge,ledger)=>openMongoFictionalExportApprovals(client,{
    ...options,readCurrentRecap:(accountId,expected)=>bridge.withExactFictionalOwnerRecap(accountId,expected,
      async(actor,refs,snapshot,{expiresAt})=>{
        const draft=await createRetainedDraftComposer(ledger)(actor,refs,"recap");
        return draft.status==="draft" && {mode:"fictional-review",userId:accountId,
          recap:{roomId:refs.roomId,epoch:refs.epoch,revision:refs.revision},expiresAt,title:"Fictional review",
          body:draft.sections.flatMap(section=>section.items.map(item=>item.text)).join("\n"),
          sources:draft.evidence.map(item=>item.ref),segmentIds:snapshot.segments.map(item=>item.segmentId)};
      }),
  });
  const ledger=await ledgerFor(writer), bridge=bridgeFor(ledger);
  const socket=userId=>({connected:true,data:{userId}});
  async function seal(line) {
    const call={};
    await bridge.answered(call,socket(owner),socket(guest));
    const {roomId,epoch}=await bridge.fictionalControl({accountId:owner});
    const refs={roomId,epoch};
    for(const accountId of [owner,guest]) {
      assert.equal((await bridge.fictionalControl({accountId,expected:refs,granted:true})).granted,true);
    }
    for(const accountId of [owner,guest]) {
      assert.equal(await bridge.allowFictionalRecap({accountId,...refs}),true);
    }
    const info=await ledger.appendSpeech(principal(owner),{...refs,streamId:"synthetic",ordinal:0,text:"Send proofs Monday."});
    assert.equal((await ledger.readRevision(principal(guest),{...refs,revision:info.revision})).segments.length,0);
    const confirmation=await ledger.confirmReviewedSpeech(principal(owner),{...refs,...info,text:line,
      confirmation:"confirm-transcript-correction"});
    const finalized=await bridge.finishFictionalRecap(call);
    assert.equal(finalized.revision,confirmation.revision);
    return {...refs,revision:finalized.revision,segmentId:info.segmentId};
  }
  const earlier=await seal("Send proofs Thursday."), newest=await seal("Send proofs Friday.");
  const approvals=await approvalsFor(writer,bridge,ledger);
  const preview=await approvals.previewRecap(owner,newest);
  const grant=await approvals.approveRecap(owner,newest,"approve-this-recap",preview.digest);
  assert.ok(grant);
  assert.equal(await approvals.readFictionalApproval(owner,grant.proposalId),null);
  assert.equal(await approvals.optIn(owner,grant.proposalId,newest,"allow-fictional-notes-export"),true);
  const metadata=await writer.db(STAGING_LEDGER_DB).collection("fictional_export_approvals_v1").findOne({_id:grant.proposalId});
  assert.deepEqual(Object.keys(metadata).sort(),["_id","digest","epoch","expires","owner","proposal","purgeAt","revision","roomId","state"]);
  await writer.close();
  const readLedger=await ledgerFor(reader), reopened=bridgeFor(readLedger);
  assert.equal((await reopened.readLatestFictionalRecap(owner)).roomId,newest.roomId);
  assert.equal(await reopened.readLatestFictionalRecap("outsider"),null);
  const reopenedApprovals=await approvalsFor(reader,reopened,readLedger);
  assert.equal((await reopenedApprovals.readFictionalApproval(owner,grant.proposalId)).body,"Send proofs Friday.");
  assert.equal(await reopenedApprovals.readFictionalApproval(guest,grant.proposalId),null);
  assert.equal(await reopened.withExactFictionalOwnerRecap(guest,newest,()=>true),null);
  const brief=await reopened.withLatestFictionalRecap(owner,(actor,refs)=>
    createRetainedDraftComposer(readLedger)(actor,refs,"brief"));
  assert.match(JSON.stringify(brief),/Friday/);
  assert.doesNotMatch(JSON.stringify(brief),/Monday|Thursday/);
  assert.ok(await readLedger.confirmReviewedSpeech(principal(owner),{...earlier,text:"Send proofs Wednesday.",
    confirmation:"confirm-transcript-correction"}));
  assert.equal((await reopened.readLatestFictionalRecap(owner)).roomId,newest.roomId);
  const other=client();
  t.after(()=>other.close());
  const otherLedger=await ledgerFor(other);
  const inFlight=await reopened.withLatestFictionalRecap(owner,async()=>{
    assert.ok(await otherLedger.withdrawPostCallRecap(principal(guest),newest));
    return "must not escape";
  });
  assert.equal(inFlight,null);
  assert.equal(await reopened.readLatestFictionalRecap(owner),null);
  assert.equal(await reopenedApprovals.readFictionalApproval(owner,grant.proposalId),null);
  assert.equal(await readLedger.readExactHistoricalCitation(principal(owner),newest),null);
});
