// Staging-only adapter for a single signaling worker. This is not a browser API.
// The authenticated answer event and authenticated call-close path supply the
// membership. Neither uses a browser-selected tenant, participant list or room ID.
import {randomUUID} from "node:crypto";
const id = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);

export function createVerifiedCallConsent({ledger, findVerifiedScope}) {
  if (!ledger || typeof findVerifiedScope !== "function") throw Error("verified_scope_required");
  const live = new Map();

  function answered(call, caller, callee) {
    const accounts = [caller?.data?.userId, callee?.data?.userId];
    if (caller?.connected !== true || callee?.connected !== true || !accounts.every(id) ||
        accounts[0] === accounts[1] || live.has(call)) return null;
    const entry = {roomId:randomUUID(), accounts, tenantId:null, epoch:null, seq:0, fictional:false};
    live.set(call, entry);
    return (async () => {
      const scope = await findVerifiedScope(accounts.slice());
      if (live.get(call) !== entry || !id(scope?.tenantId) || !Array.isArray(scope.accountIds) ||
          !accounts.every(a=>scope.accountIds.includes(a))) return null;
      entry.tenantId=scope.tenantId;
      entry.fictional=scope.fictional===true;
      const epoch=await ledger.setRoom({tenantId:entry.tenantId,roomId:entry.roomId,roster:accounts,rosterSequence:++entry.seq});
      if (live.get(call)!==entry || !epoch) return null;
      entry.epoch=epoch;
      return {roomId:entry.roomId};
    })().catch(err=>{ if(live.get(call)===entry) live.delete(call); throw err; });
  }

  async function ended(call) {
    const entry=live.get(call);
    live.delete(call); // In-flight writes and reads fail closed immediately at this worker.
    if(entry?.tenantId) await ledger.setRoom({
      tenantId:entry.tenantId,roomId:entry.roomId,roster:[],rosterSequence:++entry.seq
    });
  }

  const member=(call,sessionPrincipal)=>{
    const s=live.get(call);
    return s?.epoch && s.tenantId===sessionPrincipal?.tenantId &&
      s.accounts.includes(sessionPrincipal?.accountId) ? s : null;
  };
  async function authorize(call,principal){
    const entry=member(call,principal);
    if(!entry)return false;
    const granted=await ledger.authorize(principal,entry);
    return granted && live.get(call)===entry;
  }
  async function setConsent(call,principal,granted){
    const entry=member(call,principal);
    if(!entry||typeof granted!=="boolean")return false;
    return await ledger.setConsent(principal,{roomId:entry.roomId,epoch:entry.epoch,granted}) && live.get(call)===entry;
  }
  async function read(call,principal,revision){
    const entry=member(call,principal);
    if(!entry)return null;
    const result=await ledger.readRevision(principal,{roomId:entry.roomId,epoch:entry.epoch,revision});
    return live.get(call)===entry ? result : null;
  }
  function resolveCurrentFictional({accountId, roomId}={}) {
    if (!id(accountId) || !id(roomId)) return null;
    for (const entry of live.values()) {
      if (entry.roomId !== roomId || !entry.epoch || !entry.fictional || !entry.accounts.includes(accountId)) continue;
      return { tenantId: entry.tenantId, roomId, epoch: entry.epoch, roster: [...entry.accounts], fictional: true };
    }
    return null;
  }
  return {answered,ended,authorize,setConsent,read,resolveCurrentFictional};
}
