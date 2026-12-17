import {createConsentLedger} from "./consent-ledger.mjs";
import {createVerifiedCallConsent} from "./verified-call-consent.mjs";
import {createLiveSpeechContract} from "./live-speech-contract.mjs";

const permits = new WeakSet();
export const maxReviewMs = 15 * 60 * 1000;

// Disposable staging only: no Atlas connection, file writes, recording, real
// invite links, or transfer to Notes. This deliberately does not seal recaps.
export function createPrivateLiveSpeech({accountIds, expiresAt, now = Date.now} = {}) {
  if (!Array.isArray(accountIds) || accountIds.length!==2 || new Set(accountIds).size!==2 ||
      !accountIds.every(v=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v)) ||
      !Number.isSafeInteger(expiresAt) || expiresAt<=now() || expiresAt>now()+maxReviewMs) {
    throw new Error("Private speech review requires two disposable accounts and a fixed short deadline.");
  }
  const pair = new Set(accountIds);
  const memories = new Map();
  const tombstoneCap = 64;
  const ledger = createConsentLedger({
    async findOne({_id}){return structuredClone(memories.get(_id)??null);},
    async insertOne(doc){
      if(memories.has(doc._id))throw Object.assign(Error("duplicate"),{code:11000});
      if(memories.size>=tombstoneCap || now()>=expiresAt)throw Error("review_closed");
      memories.set(doc._id,structuredClone(doc));
    },
    async replaceOne({_id,version},doc){
      if(memories.get(_id)?.version!==version)return {modifiedCount:0};
      memories.set(_id,structuredClone(doc));return {modifiedCount:1};
    },
  },{now});
  let closed=false;
  const open=()=>!closed&&now()<expiresAt;
  const admit=user=>open()&&pair.has(user?.id);
  const verified=createVerifiedCallConsent({ledger,now,allowLiveSpeech:true,findVerifiedScope:async ids=>{
    return open()&&ids.length===2&&ids.every(id=>pair.has(id)) ? {
      tenantId:"private-live-review",accountIds:ids,mode:"live",callExpiresAt:expiresAt,
    }:null;
  }});
  const contract=createLiveSpeechContract({enabled:true,now,ledger,
    resolveCallScope:id=>open()?verified.resolveLiveCallScope(id):null});
  const token=Object.freeze({admit,open,expiresAt,verified,contract,close(){
    closed=true;
    clearTimeout(timer);
    memories.clear();
  }});
  const timer=setTimeout(()=>token.close(),expiresAt-now());
  timer.unref();
  permits.add(token);
  return token;
}
export const isPrivateLiveSpeech = token => permits.has(token);
