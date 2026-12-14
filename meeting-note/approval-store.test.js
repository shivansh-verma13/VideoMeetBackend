import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openMeetingApprovalStore} from './approval-store.js';
import {makeExportEvidenceVerifier,readExportEligibleApproval} from './approval-evidence.js';

const snapshot={userId:'fiction-owner',proposalId:'fiction-proposal',status:'approved',title:'Fictional planning',body:'Reviewed recap',sources:[{meetingId:'fiction-room',segmentId:'clip-one'}],tasks:['Write a fictional follow-up']};
test('immutable scoped approval remains available after reopening a SQLite file',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'approval-fiction-'));
  const path=join(dir,'private-approvals.sqlite');
  let time=100000, store;
  try{
    store=openMeetingApprovalStore({path,now:()=>time,ttlMs:60000,maxPerOwner:1,maxTotal:2});
    store.saveApproved(snapshot);
    store.close();store=undefined;
    store=openMeetingApprovalStore({path,now:()=>time,ttlMs:60000,maxPerOwner:1,maxTotal:2});
    assert.deepEqual(store.readApproved(snapshot.userId,snapshot.proposalId),snapshot);
    assert.equal(store.readApproved('other-owner',snapshot.proposalId),null);
    store.saveApproved(snapshot);
    store.saveApproved({...snapshot,userId:'other-owner'});
    assert.throws(()=>store.saveApproved({...snapshot,body:'Unauthorised replacement'}),/APPROVAL_CONFLICT/);
    assert.throws(()=>store.saveApproved({...snapshot,proposalId:'other-proposal'}),/APPROVAL_CAPACITY/);
    time+=60000;
    assert.equal(store.readApproved(snapshot.userId,snapshot.proposalId),null);
    assert.equal(store.sweepExpired(),2);
    store.saveApproved(snapshot);
    assert.deepEqual(store.readApproved(snapshot.userId,snapshot.proposalId),snapshot);
  } finally {store?.close();await rm(dir,{recursive:true,force:true});}
});

test('prepare reevaluates owner evidence and consent; search/draft is not export permission',async()=>{
  const store=openMeetingApprovalStore({path:':memory:'});
  let purposes=['search','draft'],owner=snapshot.userId,segments=[{segmentId:'clip-one'}],reads=0;
  const verifyEvidence=makeExportEvidenceVerifier({loadMeeting:async({ownerId,meetingId})=>{
    assert.equal(ownerId,snapshot.userId);reads++;
    return {ownerId:owner,meetingId,consent:{status:'granted',purposes},segments};
  }});
  try{
    store.saveApproved(snapshot);
    const read=readExportEligibleApproval({readApproved:store.readApproved,verifyEvidence});
    assert.equal(await read('different-owner',snapshot.proposalId),null);
    assert.equal(reads,0);
    assert.equal(await read(snapshot.userId,snapshot.proposalId),null);
    purposes=['export'];
    assert.deepEqual(await read(snapshot.userId,snapshot.proposalId),snapshot);
    owner='different-owner';
    assert.equal(await read(snapshot.userId,snapshot.proposalId),null);
    owner=snapshot.userId;segments=[];
    assert.equal(await read(snapshot.userId,snapshot.proposalId),null);
  } finally {store.close();}
});
