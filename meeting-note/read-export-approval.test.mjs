import assert from "node:assert/strict";
import { test } from "node:test";
import { createCurrentExportApprovalReader } from "./read-export-approval.mjs";

function fixture() {
  const recap = { roomId: "sample-room", epoch: "sample-epoch", revision: 8 };
  const proposal = { userId:"video-owner", proposalId:"sample-proposal", status:"approved", recap,
    title:"Fictional review", body:"Approve the sample sign.", sources:[{meetingId:recap.roomId,segmentId:"sample-citation"}] };
  let evidence = { userId:proposal.userId, ...recap, exportAllowed:true,
    segments:[{segmentId:"sample-citation", text:"Private even in the test"}] };
  const read = createCurrentExportApprovalReader({
    loadApproval:async (userId,id) => {
      assert.equal(userId,proposal.userId);
      assert.equal(id,proposal.proposalId);
      return proposal;
    },
    readExportEvidence:async (userId,refs) => {
      assert.equal(userId,proposal.userId);
      assert.deepEqual(refs,proposal.recap);
      return evidence;
    },
  });
  return { proposal, read, check:()=>read(proposal.userId,proposal.proposalId), setEvidence:value=>{evidence=value;},
    patchEvidence:patch=>Object.assign(evidence,patch) };
}

test("returns the same immutable snapshot without exposing original segments", async () => {
  const { check,proposal } = fixture();
  const approval = await check();
  assert.deepEqual(approval,proposal);
  assert.ok(!JSON.stringify(approval).includes("Private even in the test"));
  approval.body = "Changed by caller";
  assert.equal((await check()).body,proposal.body);
});

test("denies stale, revoked, cross-account and missing-citation approvals at time of use", async () => {
  for (const patch of [{revision:9},{epoch:"replacement-epoch"},{roomId:"another-room"},{exportAllowed:false},
    {exportAllowed:undefined},{userId:"another-owner"},{segments:[{segmentId:"not-the-approved-citation"}]}]) {
    const {check,patchEvidence} = fixture();
    assert.ok(await check());
    patchEvidence(patch);
    assert.equal(await check(),null);
  }
  const {check,setEvidence} = fixture();
  setEvidence(null);
  assert.equal(await check(),null);
});

test("refuses an empty or mutated citation set and a rejected or wrong-owner approval", async () => {
  for (const patch of [{sources:[]},{sources:[{meetingId:"another-room",segmentId:"sample-citation"}]},
    {status:"revoked"},{recap:{roomId:"sample-room",epoch:null,revision:8}}]) {
    const {proposal,check} = fixture();
    Object.assign(proposal,patch);
    assert.equal(await check(),null);
  }
  const read=createCurrentExportApprovalReader({
    loadApproval:async()=>fixture().proposal,
    readExportEvidence:async()=>assert.fail("Wrong owner must not load evidence"),
  });
  assert.equal(await read("another-owner","sample-proposal"),null);
});
