import {createConsentLedger} from "./consent-ledger.mjs";
import {createLiveAtlasVectorWriter} from "./live-atlas-vector-writer.mjs";
import {createVerifiedCallConsent} from "./verified-call-consent.mjs";

// The rehearsal must mount this pair as a unit. Never give signaling or the
// speech route the raw ledger; its deactivation methods do not delete vectors.
export function createIndexedFictionalSpeech({
  explicitlyFictional=false, client, consentCollection, vectors,
  embedLocal, dimensions, modelVersion, findVerifiedScope, now=Date.now,
}={}) {
  if (explicitlyFictional!==true) throw Error("Fictional vector lifecycle only");
  const base = createConsentLedger(consentCollection,{now});
  const writer = createLiveAtlasVectorWriter({
    client,consentCollection,vectors,embedLocal,dimensions,modelVersion,now,
  });
  const ledger = Object.freeze({
    ...base,
    setRoom: writer.changeRoster,
    setConsent: (principal,change) => change?.granted===false
      ? writer.withdraw(principal,change) : base.setConsent(principal,change),
    finishForPostCallRecap: writer.finishForRecap,
  });
  const verifiedCallConsent = createVerifiedCallConsent({
    ledger, now, async findVerifiedScope(accountIds) {
      const scope = await findVerifiedScope(accountIds);
      return scope?.fictional===true ? scope : null;
    },
  });
  let publishing = false;
  // Intended for an internal call controller or worker. A browser must not
  // choose a revision, supply a deadline or call this operation directly.
  async function publishLatest(call,principal) {
    if (publishing) return "lexical";
    publishing = true;
    try {
      const current = await verifiedCallConsent.resolveFictionalVectorPublication(call,principal);
      if (!current) return "lexical";
      return await writer.publish(principal,current) ? "indexed" : "lexical";
    } catch {
      // A vector failure cannot block text search, but withdrawal does not use
      // this fallback: its transaction must finish or be reported as failed.
      return "lexical";
    } finally {
      publishing = false;
    }
  }
  return Object.freeze({ledger,verifiedCallConsent,publishLatest});
}
