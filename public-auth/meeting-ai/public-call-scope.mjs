import { randomUUID } from "node:crypto";

// In-memory live scope follows the signaling process. It never authorizes
// retained reads or holds audio/transcript content. Restart fails closed.
export function createPublicCallScope({getBinding, isEligible, now=Date.now}) {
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
    const room={id:randomUUID(), expiresAt:call.expiresAt, revision:0, peers:[
      {socket:caller, userId:a.userId, sessionKey:a.sessionKey, optedIn:false, version:0},
      {socket:callee, userId:b.userId, sessionKey:b.sessionKey, optedIn:false, version:0},
    ]};
    byCall.set(call,room);
    byRoom.set(room.id,room);
    for (const p of room.peers) byAccount.set(p.userId,room);
  }
  function closed(call) {
    const room=byCall.get(call);
    if (!room) return;
    byCall.delete(call);
    byRoom.delete(room.id);
    for (const p of room.peers) if(byAccount.get(p.userId)===room) byAccount.delete(p.userId);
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
    optedIn:p.optedIn,consentVersion:p.version,bothOptedIn:room.peers.every(x=>x.optedIn)});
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
    if (!optedIn || !p.optedIn) {p.version++;room.revision++;p.optedIn=optedIn;}
    return state(room,p);
  }
  // A consumer must carry this revision into its write fence; authorizing once
  // is not permission to publish after a participant withdraws or leaves.
  async function authorize(actor,roomId) {
    const room=byRoom.get(roomId);
    if(!peer(room,actor)||!await eligible(room)||!room.peers.every(p=>p.optedIn)) return null;
    const revision=room.revision;
    return Object.freeze({roomId,revision,expiresAt:room.expiresAt,
      current:()=>Boolean(peer(room,actor)) && room.revision===revision && room.peers.every(p=>p.optedIn)});
  }
  return {opened,closed,read,consent,authorize};
}

