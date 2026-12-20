// Shared handler logic. Neither this module nor the local adapter authorizes
// hosted transport; explicit observedIngress must be supplied by the launcher.
import {createStagingSpeechHandlers} from "./staging-speech-handlers.mjs";
import {createSpeechCitedAnswer} from "./speech-cited-answer.mjs";
import {createRetainedMeetingSearch} from "./retained-meeting-search.mjs";
import {createRetainedDraftComposer} from "./retained-draft-composer.mjs";

const own=(body,keys)=>body && typeof body==="object" && !Array.isArray(body) &&
  Object.keys(body).length===keys.length && keys.every(key=>Object.hasOwn(body,key));
const respond=(res,status,value)=>res.status(status).json(value);
const denied=res=>respond(res,404,{code:"speech_unavailable"});
const invalid=res=>respond(res,400,{code:"invalid_input"});
const peerScope=["callId","roomId","epoch"];

export function createReviewedSpeechRoutes({admission,sessionUser,ledger,verifiedCallConsent,
  observedIngress,reviewedOnly,notesAvailable=false,retainedSearch,now=Date.now}={}) {
  if (!admission || typeof observedIngress!=="function")throw Error("No verified ingress policy");
  if (![sessionUser,verifiedCallConsent?.fictionalControl,verifiedCallConsent?.resolveFictionalBrowserScope,
    verifiedCallConsent?.readFictionalCaptionFeed,ledger?.appendSpeech,ledger?.readRevision]
      .every(fn=>typeof fn==="function")) throw Error("Authoritative fictional rehearsal adapters required");

  const endpoint=fn=>async(req,res)=>{
    res.setHeader("Cache-Control","no-store");
    try {
      if(observedIngress(req)!==true)return denied(res);
      const user=await sessionUser(req);
      if(!admission.admit(req,user))return denied(res);
      return await fn(req,res,user);
    } catch { return denied(res); }
  };

  function textOperation(action,names){
    return endpoint(async(req,res,user)=>{
      if(!own(req.body,[...peerScope,...names]))return invalid(res);
      const {callId,...body}=req.body;
      const expected={callId,roomId:body.roomId,epoch:body.epoch,...(names.includes("revision")&&{revision:body.revision})};
      if(!await admission.authorize(req,user,expected))return denied(res);
      const transport=createStagingSpeechHandlers({
        enabled:true,fictionalOnly:true,ledger,sessionUser:()=>user,
        sameOrigin:()=>admission.admit(req,user),
        async resolveCurrent(query){
          if(!await admission.authorize(req,user,expected))return null;
          const result=await verifiedCallConsent.resolveFictionalBrowserScope(query);
          return await admission.authorize(req,user,expected) ? result : null;
        },
      });
      return transport[action]({body},res);
    });
  }

  const historyAnswer=reviewedOnly && retainedSearch
    ? createRetainedMeetingSearch(ledger,{hybrid:retainedSearch.hybrid}) : null;
  const retainedAnswer=reviewedOnly ? createSpeechCitedAnswer(ledger,{finalized:true}) : null;
  const retainedDraft=reviewedOnly ? createRetainedDraftComposer(ledger) : null;
  const revisionScope=["roomId","epoch","revision"];
  const validRevision=b=>typeof b.roomId==="string" && typeof b.epoch==="string" &&
    Number.isSafeInteger(b.revision) && b.revision>=0;
  return {
    consent:endpoint(async(req,res,user)=>{
      if(!own(req.body,[...peerScope,"granted"]) || typeof req.body.granted!=="boolean")return invalid(res);
      const {callId,roomId,epoch,granted}=req.body;
      const expected={callId,roomId,epoch};
      if(!await admission.canChangeOwnConsent(req,user,expected))return denied(res);
      const state=await verifiedCallConsent.fictionalControl({accountId:user.id,expected:{roomId,epoch},granted});
      // Revocation deliberately rotates the epoch. Re-verify the new generation
      // rather than returning old text or pretending no change occurred.
      if(state?.callId!==callId || state.roomId!==roomId || state.granted!==granted ||
          !await admission.canChangeOwnConsent(req,user,{...expected,epoch:state.epoch}))return denied(res);
      return respond(res,200,{granted:state.granted,consented:state.consented,epoch:state.epoch});
    }),
    feed:endpoint(async(req,res,user)=>{
      if(!own(req.body,[...peerScope,"revision"]))return invalid(res);
      if(!await admission.authorize(req,user,req.body))return denied(res);
      const view=await verifiedCallConsent.readFictionalCaptionFeed({accountId:user.id,...req.body});
      if(!view || !await admission.authorize(req,user,req.body))return denied(res);
      return respond(res,200,view);
    }),
    ...(reviewedOnly ? {
      capability:endpoint(async(req,res,user)=>{
        if (!own(req.body,[])) return invalid(res);
        const live=await verifiedCallConsent.fictionalControl({accountId:user.id});
        const refs=live && {callId:live.callId,roomId:live.roomId,epoch:live.epoch};
        // History is optional while authority for an active call is not.
        // Do not put a separate retained-record read on the live control path.
        let retained=null;
        if (!live) {
          try { retained=await verifiedCallConsent.withLatestFictionalRecap(user.id,
            (_actor,{roomId,epoch,revision})=>({roomId,epoch,revision})); }
          catch { /* fail closed for history only */ }
        }
        const allowed=refs && await admission.canChangeOwnConsent(req,user,refs);
        const caption=allowed ? {...refs,granted:live.granted===true,consented:live.consented===true,
          askedByOther:live.askedByOther===true} : null;
        const during=caption?.consented && Number.isSafeInteger(live.revision) &&
          await admission.authorize(req,user,{...refs,revision:live.revision}) ? {...refs,revision:live.revision} : null;
        return admission.admit(req,user) ? respond(res,200,{mode:"fictional-review",accountId:user.id,
          caption,during,retained:retained??null,notesReviewAvailable:notesAvailable===true}) : denied(res);
      }),
      retain:endpoint(async(req,res,user)=>{
        if (!own(req.body,[...peerScope,"approveRetention"]) || req.body.approveRetention!==true) return invalid(res);
        const {callId,roomId,epoch}=req.body, refs={callId,roomId,epoch};
        if (!await admission.authorize(req,user,refs))return denied(res);
        const approved=await verifiedCallConsent.allowFictionalRecap({accountId:user.id,roomId,epoch});
        return approved && await admission.authorize(req,user,refs) ?
          respond(res,200,{approved:true}) : denied(res);
      }),
      retainedAnswer:endpoint(async(req,res,user)=>{
        const b=req.body, exact=own(b,[...revisionScope,"question"]) && validRevision(b);
        if ((!exact && !own(b,["question"])) || typeof b.question!=="string" || !b.question.trim() ||
            b.question.length>250) return invalid(res);
        // Prep search can span authorized retained meetings. Recap links
        // carrying an exact reference keep their existing single-meeting behavior.
        const principal=!exact && historyAnswer ? await retainedSearch.principalFor(user) : null;
        if (!exact && historyAnswer && (!principal || principal.accountId!==user.id)) return denied(res);
        const result=principal ? await historyAnswer(principal,b.question) :
          await verifiedCallConsent.withLatestFictionalRecap(user.id,
            (actor,refs)=>retainedAnswer(actor,refs,b.question),exact?b:null);
        return result && admission.admit(req,user) ? respond(res,200,result) : denied(res);
      }),
      retainedDraft:endpoint(async(req,res,user)=>{
        const b=req.body;
        if (!(own(b,["kind"]) && b.kind==="brief") &&
            !(own(b,[...revisionScope,"kind"]) && b.kind==="recap" && validRevision(b)))return invalid(res);
        const result=await verifiedCallConsent.withLatestFictionalRecap(user.id,
          (actor,refs)=>retainedDraft(actor,refs,b.kind),b.kind==="recap"?b:null);
        return result && admission.admit(req,user) ? respond(res,200,result) : denied(res);
      }),
      lease:endpoint(async(req,res,user)=>{
        if (!own(req.body,peerScope)) return invalid(res);
        const permit=await admission.authorizeReviewedWrite(req,user,req.body);
        const time=now();
        if (!permit || permit.writeDeadline<=time) return denied(res);
        return respond(res,200,{...req.body,granted:true,allParticipants:true,expiresAt:Math.min(time+4000,permit.writeDeadline)});
      }),
      confirm:endpoint(async(req,res,user)=>{
        if (!own(req.body,[...peerScope,"streamId","ordinal","text","confirmation"]) ||
            req.body.confirmation!=="speaker-review") return invalid(res);
        const {callId,roomId,epoch,streamId,ordinal,text}=req.body;
        const expected={callId,roomId,epoch};
        if (!await admission.authorize(req,user,expected)) return denied(res);
        const scope=await verifiedCallConsent.resolveFictionalBrowserScope({accountId:user.id,roomId});
        if (!scope || scope.fictional!==true || scope.roomId!==roomId || scope.epoch!==epoch ||
            !scope.roster?.includes(user.id)) return denied(res);
        const permit=await admission.authorizeReviewedWrite(req,user,expected);
        if (!permit) return denied(res);
        // This is speaker-authored wording, not a voice identity claim. Do
        // not accept client identity/time metadata or persist a raw draft.
        const result=await ledger.appendSpeech({tenantId:scope.tenantId,accountId:user.id},
          {roomId,epoch,streamId,ordinal,text,writeDeadline:permit.writeDeadline});
        if (!result || !await admission.authorize(req,user,expected)) return denied(res);
        return respond(res,200,result);
      }),
    } : {append:textOperation("append",["streamId","ordinal","text"])}),
    answer:textOperation("answer",["revision","question"]),
  };
}
