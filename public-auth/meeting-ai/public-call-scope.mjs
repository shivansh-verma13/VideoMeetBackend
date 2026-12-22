import { randomUUID } from "node:crypto";
import { createSpeechCitedAnswer } from "./speech-cited-answer.mjs";

// In-memory live scope follows the signaling process. It never authorizes
// retained reads or handles raw audio. Restart fails closed.
export function createPublicCallScope({getBinding, isEligible, history, semantic, now=Date.now}) {
  const byAccount=new Map(), byRoom=new Map(), byCall=new WeakMap();
  const bindingFor=socket=>{
    const b=socket && getBinding(socket);
    return typeof b?.userId==="string" && /^[a-f0-9]{64}$/.test(b.sessionKey) ? b : null;
  };
  function opened(call, caller, callee) {
    const a=bindingFor(caller), b=bindingFor(callee);
    if (!a || !b || a.userId===b.userId || !caller.connected || !callee.connected ||
        !Number.isSafeInteger(call.expiresAt) || call.expiresAt<=now() ||
        byAccount.has(a.userId) || byAccount.has(b.userId)) return;
    const room={id:randomUUID(), expiresAt:call.expiresAt, revision:0, transcriptRevision:0, epoch:randomUUID(), lines:[], peers:[
      {socket:caller, userId:a.userId, sessionKey:a.sessionKey, optedIn:false, version:0},
      {socket:callee, userId:b.userId, sessionKey:b.sessionKey, optedIn:false, version:0},
    ]};
    // Call links name their host. Without one the caller owns the kept lines.
    room.ownerId=[a.userId,b.userId].includes(call.hostUserId) ? call.hostUserId : a.userId;
    room.approvals=new Map();
    for(const p of room.peers)p.keepVersion=0;
    byCall.set(call,room);
    byRoom.set(room.id,room);
    for (const p of room.peers) byAccount.set(p.userId,room);
  }
  function closed(call,disposition) {
    const room=byCall.get(call);
    if (!room) return;
    const keep=disposition==="hangup" && typeof history?.persistClosed==="function" && current(room) &&
      room.lines.length>0 && room.peers.every(p=>p.optedIn && room.approvals.get(p.userId)===room.transcriptRevision);
    const receipt=keep ? {tenantId:"public-videomeet",roomId:room.id,epoch:room.epoch,
      revision:room.transcriptRevision,ownerId:room.ownerId,closedAt:now(),
      participantIds:room.peers.map(p=>p.userId),approvals:room.peers.map(p=>({accountId:p.userId,
        epoch:room.epoch,revision:room.transcriptRevision})),
      segments:room.lines.map(({segmentId,speakerId,text})=>({segmentId,speakerId,text})),
    } : null;
    byCall.delete(call);
    byRoom.delete(room.id);
    room.lines.length=0;
    room.approvals.clear();
    for (const p of room.peers) if(byAccount.get(p.userId)===room) byAccount.delete(p.userId);
    // Ordinary call teardown does not depend on history. Recheck both signed
    // sessions before submitting a finalized receipt created at deliberate hang-up.
    if(receipt) return Promise.all(room.peers.map(p=>isEligible(p.socket)))
      .then(checks=>checks.every(ok=>ok===true)?history.persistClosed(receipt):null)
      .catch(()=>null);
  }
  function current(room) {
    return room && byRoom.get(room.id)===room && room.expiresAt>now() &&
      room.peers.every(p=>{
        const binding=bindingFor(p.socket);
        return p.socket.connected && binding?.sessionKey===p.sessionKey && binding?.userId===p.userId;
      });
  }
  function peer(room, actor) {
    return current(room) && room.peers.find(p=>p.userId===actor?.accountId && p.sessionKey===actor.sessionKey);
  }
  const state=(room,p)=>({roomId:room.id,expiresAt:room.expiresAt,
    optedIn:p.optedIn,consentVersion:p.version,bothOptedIn:room.peers.every(x=>x.optedIn),
    peerOptedIn:room.peers.some(x=>x!==p&&x.optedIn),
    sharedLines:room.peers.every(x=>x.optedIn)?room.lines.map(({segmentId,text})=>({segmentId,text})):[],
    ...(history&&{transcriptRevision:room.transcriptRevision,
      keepVersion:p.keepVersion,keepApproved:room.approvals.get(p.userId)===room.transcriptRevision,
      bothKeepApproved:room.peers.every(x=>room.approvals.get(x.userId)===room.transcriptRevision)})});
  async function eligible(room) {
    try {return (await Promise.all(room.peers.map(p=>isEligible(p.socket)))).every(x=>x===true) && current(room);}
    catch {return false;}
  }
  async function read(actor) {
    const room=byAccount.get(actor?.accountId), p=peer(room,actor);
    return p && await eligible(room) ? state(room,p) : null;
  }
  async function consent(actor, {roomId, optedIn, consentVersion}) {
    if (typeof optedIn!=="boolean" || !Number.isSafeInteger(consentVersion) || consentVersion<0) return null;
    const room=byRoom.get(roomId), p=peer(room,actor);
    if (!p) return null;
    // Withdraw immediately after the signed HTTP session is authenticated;
    // another participant's unavailable session must not block withdrawal.
    if (optedIn && (!await eligible(room) || p.version!==consentVersion)) return null;
    if (!optedIn) {
      room.revision++;
      room.epoch=randomUUID();
      room.lines.length=0;
      room.transcriptRevision=0;
      room.approvals.clear();
      // Both peers must opt in again on a fresh transcript after withdrawal.
      for(const member of room.peers){member.version++;member.keepVersion++;member.optedIn=false;}
    } else if(!p.optedIn) {p.version++;room.revision++;p.optedIn=true;}
    return state(room,p);
  }
  // A consumer must carry this revision into its write fence; authorizing once
  // is not permission to publish after a participant withdraws or leaves.
  async function authorize(actor,roomId,consentVersion) {
    const room=byRoom.get(roomId);
    const member=peer(room,actor);
    if(!member||!await eligible(room)||!room.peers.every(p=>p.optedIn)||
      (consentVersion!==undefined&&member.version!==consentVersion)) return null;
    const revision=room.revision;
    return Object.freeze({roomId,revision,expiresAt:room.expiresAt,
      current:()=>Boolean(peer(room,actor)) && room.revision===revision && room.peers.every(p=>p.optedIn)});
  }
  async function appendReviewed(actor,{roomId,consentVersion,clientLineId,text}) {
    if (!Number.isSafeInteger(consentVersion)||consentVersion<0||typeof clientLineId!=="string" || !/^[A-Za-z0-9_-]{1,80}$/.test(clientLineId) ||
        typeof text!=="string" || !text.trim() || text.length>1000) return null;
    const fence=await authorize(actor,roomId,consentVersion), room=byRoom.get(roomId);
    if(!fence?.current())return null;
    const previous=room.lines.find(x=>x.speakerId===actor.accountId&&x.clientLineId===clientLineId);
    if(previous)return previous.text===text.trim()?{segmentId:previous.segmentId,revision:previous.revision}:null;
    if(room.lines.length>=80)return null;
    const segmentId=randomUUID(), revision=++room.transcriptRevision;
    room.approvals.clear();
    room.lines.push({segmentId,revision,clientLineId,speakerId:actor.accountId,text:text.trim()});
    return {segmentId,revision};
  }
  async function answer(actor,{roomId,consentVersion,question}) {
    if(!Number.isSafeInteger(consentVersion)||consentVersion<0||typeof question!=="string" || !question.trim() || question.length>250)return null;
    const fence=await authorize(actor,roomId,consentVersion), room=byRoom.get(roomId);
    if(!fence?.current())return null;
    const epoch=room.epoch, revision=room.transcriptRevision;
    // Never send raw candidates to a model or construct a quote from a client-supplied identity.
    const compose=createSpeechCitedAnswer({readRevision(principal,ref){
      if(!fence.current()||principal.accountId!==actor.accountId||ref.epoch!==epoch||
        ref.roomId!==roomId||ref.revision!==revision)return null;
      return {segments:room.lines.filter(line=>line.revision<=revision)};
    }},{semantic});
    const result=await compose({accountId:actor.accountId,tenantId:"public-videomeet"},
      {roomId,epoch,revision},question.trim());
    return await eligible(room) && fence.current()?result:null;
  }
  async function keep(actor,{roomId,approved,transcriptRevision,keepVersion}){
    if(typeof history?.persistClosed!=="function"||typeof approved!=="boolean"||
       !Number.isSafeInteger(transcriptRevision)||transcriptRevision<1)return null;
    const room=byRoom.get(roomId), p=peer(room,actor);
    if(!p||!Number.isSafeInteger(keepVersion)||keepVersion<0)return null;
    if(approved){
      const fence=await authorize(actor,roomId);
      if(!fence?.current()||room.transcriptRevision!==transcriptRevision||p.keepVersion!==keepVersion)return null;
      room.approvals.set(p.userId,transcriptRevision);
    }else room.approvals.delete(p.userId);
    p.keepVersion++;
    return state(room,p);
  }
  return {opened,closed,read,consent,authorize,appendReviewed,answer,keep};
}

