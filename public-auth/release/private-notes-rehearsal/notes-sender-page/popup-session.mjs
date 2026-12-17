export const notesOrigin="https://videomeet-notes-rehearsal.onrender.com";
const videoOrigin="https://videomeet-ai-staging.onrender.com";
const popupUrl=notesOrigin+"/export/meeting";
const outcomes=new Set(["saved","declined","expired"]);
const strictKeys=(value,keys)=>value && typeof value==="object" && !Array.isArray(value) &&
  Object.keys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key));

export function createNotesPopupSession({view,prepare,notify=()=>{},now=Date.now}){
  let active=null;
  function stop(close=true){
    const held=active;active=null;
    if(!held)return;
    clearTimeout(held.timer);
    view.removeEventListener("message",held.receive);
    held.abort.abort();
    held.proof=null;
    if(close)try{held.popup?.close();}catch{}
  }
  function start({proposalId,approved,optedIn,deadline}={}){
    if(active || view.location.origin!==videoOrigin || approved!==true || optedIn!==true ||
        typeof proposalId!=="string" || !/^[a-f0-9]{64}$/.test(proposalId) ||
        !Number.isSafeInteger(deadline) || deadline<=now())return false;
    const held={ready:false,proof:null,delivered:false,deadline,popup:null,abort:new AbortController()};
    active=held;
    function failed(reason){if(active===held){stop();notify(reason);}}
    function arm(limit){
      clearTimeout(held.timer);
      held.timer=setTimeout(()=>failed("expired"),Math.max(0,limit-now()));
    }
    function deliver(){
      if(active!==held || held.delivered || !held.ready || !held.proof)return;
      if(held.expiry<=now()||held.popup.closed){failed("expired");return;}
      const proof=held.proof;
      held.proof=null;held.delivered=true;
      try{held.popup.postMessage({type:"notes-export:request",proof},notesOrigin);}
      catch{failed("unavailable");return;}
      notify("delivered");
    }
    held.receive=event=>{
      if(active!==held || event.origin!==notesOrigin || event.source!==held.popup || !held.popup)return;
      const message=event.data;
      if(!held.delivered && strictKeys(message,["type"]) && message.type==="notes-export:ready"){
        held.ready=true;deliver();
      }else if(held.delivered && strictKeys(message,["type","outcome"]) && message.type==="notes-export:result" &&
               outcomes.has(message.outcome)){
        if(held.expiry<=now()){failed("expired");return;}
        // Preserve the separate Notes tab so the user can open its saved library.
        stop(false);notify(message.outcome);
      }
    };
    view.addEventListener("message",held.receive);
    // Do this before awaiting any server I/O, within the user's trusted click.
    try{held.popup=view.open(popupUrl,"_blank","popup");}catch{}
    if(!held.popup || held.popup.closed){failed("blocked");return false;}
    arm(Math.min(deadline,now()+90_000));
    notify("waiting");
    void (async()=>{
      try{
        const response=await prepare(proposalId,held.abort.signal);
        if(active!==held)return;
        const prepared=response?.preparation;
        if(response?.fictionalHandoffAvailable!==true || response.saved!==false ||
            !strictKeys(prepared,["proof","consentUrl","expiresAt"]) || prepared.consentUrl!==popupUrl ||
            typeof prepared.proof!=="string" || !/^[a-zA-Z0-9_-]{43}$/.test(prepared.proof) ||
            !Number.isSafeInteger(prepared.expiresAt) || prepared.expiresAt<=now() || prepared.expiresAt>deadline){
          failed("unavailable");return;
        }
        held.proof=prepared.proof;held.expiry=prepared.expiresAt;
        arm(held.expiry);
        deliver();
      }catch{failed("unavailable");}
    })();
    return true;
  }
  return {start,stop};
}
