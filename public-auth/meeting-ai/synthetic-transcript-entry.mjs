import {PRIVATE_AI_ORIGIN} from "./private-staging-policy.js";

const owner="fictional-vm-review-owner";
const tenantId="videomeet-synthetic-rehearsal";
const text="The fictional demo moved to Thursday.";
const id=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(value);

// Unmounted. The caller must supply authenticated identity/origin from its
// server request context and the exact room scope from a trusted controller.
// The controller still owns deadlines, room closure and transcript cleanup.
export function createSyntheticTranscriptEntry({mode,scope,ledger,now=Date.now}={}){
  if(mode!=="private-synthetic-review"||scope?.tenantId!==tenantId||
      (scope.ownerId!==undefined&&!id(scope.ownerId))||!id(scope.roomId)||!id(scope.epoch)||!Number.isSafeInteger(scope.expiresAt)||
      typeof ledger?.appendSpeech!=="function"||typeof ledger?.authorize!=="function")return null;
  const initial=now();
  const {roomId,epoch,expiresAt}=scope;
  if(!Number.isSafeInteger(initial)||expiresAt<=initial||expiresAt-initial>10*60*1000)return null;
  const trustedScope=Object.freeze({roomId,epoch});
  const principal=Object.freeze({tenantId,accountId:scope.ownerId??owner});
  const active=()=>now()<expiresAt;

  return async function reveal({origin,sessionUser,body}={}){
    if(!active()||origin!==PRIVATE_AI_ORIGIN||sessionUser?.id!==principal.accountId||
        !body||typeof body!=="object"||Array.isArray(body)||Object.keys(body).length!==1||
        !Object.hasOwn(body,"action")||body.action!=="reveal-next-fixture-line")return null;
    if(!await ledger.authorize(principal,trustedScope)||!active())return null;
    const receipt=await ledger.appendSpeech(principal,{...trustedScope,streamId:"synthetic-fixture",ordinal:0,text});
    return receipt&&active()&&await ledger.authorize(principal,trustedScope)&&active()?receipt:null;
  };
}
