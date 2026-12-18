// Staging-only adapter for a single signaling worker. This is not a browser API.
// The authenticated answer event and authenticated call-close path supply the
// membership. Neither uses a browser-selected tenant, participant list or room ID.
import {randomUUID} from "node:crypto";
const id = v => typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);

export function createVerifiedCallConsent({ledger, findVerifiedScope, now = Date.now}) {
  if (!ledger || typeof findVerifiedScope !== "function") throw Error("verified_scope_required");
  const live = new Map();
  const latestFinalized = new Map();
  const retentionMs = 24 * 60 * 60 * 1000;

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
  // Browser-facing rehearsal only. The session user determines the scope;
  // there is no room selector or client-supplied tenant or participant list.
  async function fictionalStatus(accountId) {
    if (!id(accountId)) return null;
    const current = () => [...live.entries()].filter(([, entry]) =>
      entry.epoch && entry.fictional && entry.accounts.includes(accountId));
    const matches = current();
    if (matches.length !== 1) return null;
    const [call, entry] = matches[0];
    const principal = { tenantId: entry.tenantId, accountId };
    const status = await ledger.readConsent(principal, entry.roomId);
    const active = current();
    if (!status || active.length !== 1 || active[0][0] !== call || active[0][1] !== entry) return null;
    return { call, entry, principal, status };
  }
  async function fictionalControl({ accountId, expected, granted } = {}) {
    const state = await fictionalStatus(accountId);
    if (!state) return null;
    if (expected) {
      if (expected.roomId !== state.entry.roomId || expected.epoch !== state.status.epoch ||
          typeof granted !== "boolean") return null;
      const ok = await ledger.setConsent(state.principal, { ...expected, granted });
      if (!ok) return null;
    }
    const latest = expected ? await fictionalStatus(accountId) : state;
    if (!latest || latest.entry !== state.entry) return null;
    return { roomId: latest.entry.roomId, ...latest.status, fictional: true,
      ...(id(latest.call?.id) ? {callId:latest.call.id} : {}) };
  }
  async function resolveFictionalBrowserScope({ accountId, roomId } = {}) {
    const state = await fictionalStatus(accountId);
    if (!state || state.entry.roomId !== roomId) return null;
    return { tenantId:state.entry.tenantId, roomId, epoch:state.status.epoch,
      roster:[...state.entry.accounts], fictional:true };
  }
  async function allowFictionalRecap({ accountId, roomId, epoch } = {}) {
    const state = await fictionalStatus(accountId);
    if (!state || !state.status.consented || state.entry.roomId !== roomId ||
        state.status.epoch !== epoch) return false;
    return ledger.allowPostCallRecap(state.principal, { roomId, epoch });
  }

  // Only the trusted rehearsal controller can intentionally finish a recap.
  // Ordinary browser hang-up, disconnect and expiry still call ended().
  async function finishFictionalRecap(call) {
    const entry = live.get(call);
    if (!entry?.fictional || !entry.epoch) return null;
    const current = await ledger.readConsent(
      { tenantId: entry.tenantId, accountId: entry.accounts[0] }, entry.roomId,
    );
    if (live.get(call) !== entry) return null;
    live.delete(call);
    const scope = { tenantId: entry.tenantId, roomId: entry.roomId, epoch: current?.epoch };
    try {
      const revision = current && await ledger.finishForPostCallRecap({...scope,fictionalOwnerId:entry.accounts[0]});
      if (revision !== null && Number.isSafeInteger(revision)) {
        const refs = { ...scope, revision };
        const expiresAt = now() + retentionMs;
        if (!ledger.supportsDurableLatest) for (const accountId of entry.accounts) {
          latestFinalized.delete(accountId);
          latestFinalized.set(accountId, { refs, expiresAt, ownerId:entry.accounts[0] });
        }
        // This is only a bounded, process-local pointer. Ledger authorization
        // and expiry still apply on each read, and nothing is listable globally.
        while (latestFinalized.size > 1000) latestFinalized.delete(latestFinalized.keys().next().value);
        return refs;
      }
      // Also clears active text if the epoch changed during completion.
      await ledger.setRoom({ ...scope, roster:[], rosterSequence:++entry.seq });
      return null;
    } catch (error) {
      await ledger.setRoom({ ...scope, roster:[], rosterSequence:++entry.seq });
      throw error;
    }
  }
  async function withLatestFictionalRecap(accountId, read, expected) {
    if (!id(accountId)) return null;
    if (ledger.supportsDurableLatest) {
      const found=await ledger.locateLatestFictionalRecap(accountId);
      if (!found || (expected && (expected.roomId!==found.roomId || expected.epoch!==found.epoch ||
          expected.revision!==found.revision))) return null;
      const {expiresAt,fictionalOwnerId,...refs}=found;
      const principal={tenantId:refs.tenantId,accountId};
      const snapshot=await ledger.readFinalizedSpeech(principal,refs);
      if (!snapshot) return null;
      const result=await read(principal,refs,snapshot,{expiresAt,ownerId:fictionalOwnerId});
      const current=await ledger.locateLatestFictionalRecap(accountId);
      if (!current || expiresAt<=now() || Object.keys(found).some(key=>current[key]!==found[key])) return null;
      return result;
    }
    const pointer = latestFinalized.get(accountId);
    if (!pointer) return null;
    const {refs, expiresAt} = pointer;
    if (expiresAt <= now()) {
      latestFinalized.delete(accountId);
      return null;
    }
    if (expected && (expected.roomId !== refs.roomId || expected.epoch !== refs.epoch ||
        expected.revision !== refs.revision)) return null;
    const principal = {tenantId:refs.tenantId, accountId};
    const current = async () => latestFinalized.get(accountId) === pointer &&
      expiresAt > now() && await ledger.readFinalizedSpeech(principal, refs);
    const snapshot = await current();
    if (!snapshot) return null;
    const result = await read(principal, refs, snapshot, {expiresAt, ownerId:pointer.ownerId});
    return await current() && latestFinalized.get(accountId) === pointer && expiresAt > now()
      ? result : null;
  }
  async function withExactFictionalOwnerRecap(accountId,expected,read) {
    const find=()=>ledger.locateFictionalRecap?.(accountId,expected);
    const found=await find();
    if (!found) return null;
    const {expiresAt,...refs}=found;
    const principal={tenantId:refs.tenantId,accountId};
    const snapshot=await ledger.readFinalizedSpeech(principal,refs);
    if (!snapshot) return null;
    const result=await read(principal,refs,snapshot,{expiresAt});
    const confirmed=await find();
    return confirmed?.tenantId===refs.tenantId && confirmed.expiresAt===expiresAt ? result : null;
  }

  function readLatestFictionalRecap(accountId) {
    return withLatestFictionalRecap(accountId, (_principal, refs, result) => ({
      roomId:refs.roomId, epoch:refs.epoch, revision:result.revision,
      evidence:result.segments.map(({segmentId,text}) => ({segmentId,text})),
    }));
  }
  async function withdrawLatestFictionalRecap(accountId, expected) {
    if (!id(accountId)) return false;
    const pointer=latestFinalized.get(accountId);
    const exact=await ledger.locateFictionalRecap?.(accountId,expected,{ownerOnly:false});
    const fallback=pointer && pointer.expiresAt>now() && pointer.refs.roomId===expected.roomId &&
      pointer.refs.epoch===expected.epoch && pointer.refs.revision===expected.revision ? pointer.refs : null;
    const refs=exact??fallback;
    if (!refs) return false;
    const ok=await ledger.withdrawPostCallRecap({tenantId:refs.tenantId,accountId},refs);
    if (ok) for (const [id, other] of latestFinalized) {
      if (other.refs.tenantId===refs.tenantId && other.refs.roomId===refs.roomId && other.refs.epoch===refs.epoch) latestFinalized.delete(id);
    }
    return ok;
  }

  return {withExactFictionalOwnerRecap,withLatestFictionalRecap,readLatestFictionalRecap,withdrawLatestFictionalRecap,answered,ended,authorize,setConsent,read,resolveCurrentFictional,fictionalControl,resolveFictionalBrowserScope,allowFictionalRecap,finishFictionalRecap};
}
