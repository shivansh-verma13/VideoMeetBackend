import {createNotesPopupSession} from "./popup-session.mjs";

const form=document.getElementById("sign-in"), review=document.getElementById("review");
const status=document.getElementById("status"), approve=document.getElementById("approve");
const optIn=document.getElementById("opt-in"),open=document.getElementById("open-notes");
const close=document.getElementById("close-notes"),revoke=document.getElementById("revoke");
const signOut=document.getElementById("sign-out");
const update=text=>{status.textContent=text;};
const prefix="/meeting-ai/speech/notes-review/";
let state=null,busy=false,deadlineTimer=null,activePopup=false;
const id=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(value);
const validScope=value=>id(value?.roomId)&&id(value?.epoch)&&Number.isSafeInteger(value?.revision)&&value.revision>=0;
function display(){
  review.hidden=!state;
  approve.hidden=!!state?.proposalId;
  optIn.hidden=!state?.proposalId||state.optedIn||state.revoked;
  open.hidden=!state?.optedIn||activePopup;
  close.hidden=!activePopup;
  revoke.hidden=!state?.proposalId||state.revoked;
  for(const button of [approve,optIn,open,revoke,signOut])button.disabled=busy;
  form.querySelector("button").disabled=busy;
}
async function post(path,body,signal){
  const response=await fetch(path,{method:"POST",credentials:"same-origin",cache:"no-store",redirect:"error",
    headers:{"content-type":"application/json"},body:JSON.stringify(body),signal});
  return {status:response.status,data:await response.json().catch(()=>null)};
}
function erase(){
  clearTimeout(deadlineTimer);
  activePopup=false;state=null;popup.stop();
  document.getElementById("recap-title").textContent="";
  document.getElementById("recap-text").textContent="";
  document.getElementById("source-list").replaceChildren();
  display();
}
const popup=createNotesPopupSession({view:window,prepare:async(proposalId,signal)=>
  (await post(prefix+"prepare",{proposalId},signal)).data,notify(outcome){
    activePopup=outcome==="waiting"||outcome==="delivered";
    display();
    update({
      waiting:"Opening Notes. Complete the private access prompt there if prompted.",
      delivered:"Sign in separately to Notes and review the recap. Nothing has been saved.",
      saved:"Notes confirmed the save. Use the Notes window to see it.",
      declined:"Notes declined the save. Your recap stays in VideoMeet.",
      expired:"The Notes handoff expired. No new save was confirmed.",
      blocked:"The browser blocked the Notes popup. Allow it for this site and try again.",
      unavailable:"Couldn’t prepare the Notes handoff. No new save was confirmed.",
    }[outcome]);
  }});
async function run(fn){
  if(busy)return;
  busy=true;display();
  try{await fn();}
  catch{update("This private review is unavailable. Try again while it’s open.");}
  finally{busy=false;display();}
}
async function load(){
  erase();form.hidden=true;
  const response=await post(prefix+"scope",{});
  const day=response.data?.expiresAt;
  if(response.status!==200 || response.data?.mode!=="fictional-review" || !validScope(response.data.recap) ||
      !Number.isSafeInteger(day)||day<=Date.now()){
    form.hidden=false;update("Sign in to the fictional VideoMeet review account while the review is open.");return;
  }
  const recap=response.data.recap;
  const preview=await post(prefix+"preview",recap);
  const draft=preview.data?.draft;
  const deadline=Math.min(day,preview.data?.expiresAt);
  if(preview.status!==200 || preview.data?.mode!=="fictional-review" || preview.data.saved!==false ||
      typeof preview.data.digest!=="string" || !/^[a-f0-9]{64}$/.test(preview.data.digest) ||
      typeof draft?.title!=="string" || typeof draft.body!=="string" || !Number.isSafeInteger(deadline)||deadline<=Date.now()){
    update("The fictional recap is unavailable.");return;
  }
  state={recap,deadline,digest:preview.data.digest,proposalId:null,optedIn:false};
  document.getElementById("recap-title").textContent=draft.title;
  document.getElementById("recap-text").textContent=draft.body;
  const sourceList=document.getElementById("source-list");
  for(const source of Array.isArray(draft.sources)?draft.sources:[]){
    if(!id(source.segmentId)||source.meetingId!==recap.roomId)continue;
    const li=document.createElement("li");li.textContent=source.segmentId;sourceList.append(li);
  }
  document.getElementById("sources").hidden=sourceList.childElementCount===0;
  deadlineTimer=setTimeout(()=>{erase();update("This private review has ended.");},Math.max(0,deadline-Date.now()));
  update("Nothing is approved or saved yet.");
}
form.addEventListener("submit",event=>{
  event.preventDefault();
  void run(async()=>{
    const credentials=Object.fromEntries(new FormData(form));
    form.elements.password.value="";
    const result=await post("/auth/login",credentials);
    if(result.status!==200){update("VideoMeet couldn’t sign in to the fictional review account.");return;}
    await load();
  });
});
approve.addEventListener("click",()=>void run(async()=>{
  const current=state;
  if(!current || current.deadline<=Date.now() || current.proposalId)return;
  const result=await post(prefix+"approve",{...current.recap,digest:current.digest,confirmation:"approve-this-recap"});
  if(state!==current || result.status!==200 || result.data?.saved!==false || typeof result.data.proposalId!=="string" ||
      !/^[a-f0-9]{64}$/.test(result.data.proposalId)){
    update("Couldn’t approve this exact recap. Nothing was saved.");return;
  }
  current.proposalId=result.data.proposalId;current.optedIn=false;
  update("Recap approved in VideoMeet. Sending it to Notes is optional.");
}));
optIn.addEventListener("click",()=>void run(async()=>{
  const current=state;
  if(!current?.proposalId || current.deadline<=Date.now())return;
  const result=await post(prefix+"opt-in",{...current.recap,proposalId:current.proposalId,confirmation:"allow-fictional-notes-export"});
  if(state!==current || result.status!==200 || result.data?.optedIn!==true || result.data.saved!==false){
    update("Couldn’t allow export. Nothing was saved.");return;
  }
  current.optedIn=true;update("Export allowed. Open Notes to sign in and choose whether to save.");
}));
open.addEventListener("click",event=>{
  if(!event.isTrusted||busy||!state)return;
  popup.start({proposalId:state.proposalId,approved:!!state.proposalId,optedIn:state.optedIn,deadline:state.deadline});
});
close.addEventListener("click",()=>{popup.stop();activePopup=false;display();update("Notes window closed. No new save was confirmed.");});
revoke.addEventListener("click",()=>void run(async()=>{
  const current=state;
  if(!current?.proposalId)return;
  popup.stop();activePopup=false;
  const result=await post(prefix+"revoke",{proposalId:current.proposalId});
  if(state!==current||result.status!==200||result.data?.revoked!==true){update("Couldn’t revoke the approval. Try again.");return;}
  current.revoked=true;current.optedIn=false;
  update("VideoMeet export approval revoked. This recap can’t be sent again in this rehearsal.");
}));
signOut.addEventListener("click",()=>void run(async()=>{
  erase();form.hidden=false;
  const result=await post("/auth/logout",{});
  update(result.status===204?"Signed out of VideoMeet.":"Couldn’t confirm sign-out. Close this tab and try again.");
}));
window.addEventListener("pagehide",()=>popup.stop());
void run(load);
