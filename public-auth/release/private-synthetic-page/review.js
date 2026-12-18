const stage="https://videomeet-ai-staging.onrender.com";
const prefix="/private-synthetic-review";
const form=document.getElementById("sign-in"), workflow=document.getElementById("workflow");
const evidence=document.getElementById("evidence"), status=document.getElementById("status");
const question=document.getElementById("question"), proposal=document.getElementById("proposal");
let digest;
const allowed=new Set(["session","login","consent","reveal","during","retain","finish","after","brief","recap","withdraw","logout","confirm-line","notes-preview","notes-approve","notes-opt-in","notes-check"]);
const feedback={
  consent:"Consent recorded. Both accounts must opt in.",
  reveal:"Scripted text revealed. Confirm it before asking.",
  "confirm-line":"Line confirmed. Either participant can ask.",
  "notes-preview":"Fictional Notes draft shown. Nothing saved.",
  "notes-approve":"Recap approved. Export still needs a separate opt-in.",
  "notes-opt-in":"Export opt-in recorded. Nothing was sent or saved.",
  "notes-check":"This account can use the receipt. Nothing was saved.",
  retain:"Retention approval recorded for this account.",
  finish:"The recap is sealed and available to review.",
  withdraw:"Retention withdrawn. The recap is no longer available.",
};
let busy=false;
const message=text=>{status.textContent=text;};
async function askServer(action,body={}){
  if(location.origin!==stage||!allowed.has(action))throw Error("Private review unavailable");
  const response=await fetch(prefix+"/"+action,{method:"POST",credentials:"same-origin",redirect:"error",cache:"no-store",
    headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  return {status:response.status,value:await response.json().catch(()=>null)};
}
function account(role){
  const valid=["host","guest"].includes(role);
  form.hidden=valid;workflow.hidden=!valid;
  document.getElementById("account").textContent=valid?"Signed in as fictional "+role+".":"";
  for(const item of workflow.querySelectorAll("[data-host]"))item.hidden=role!=="host";
}
function citations(value,action){
  if(!Array.isArray(value?.evidence))return false;
  const excerpts=["brief","recap"].includes(action)&&Array.isArray(value.sections)?
    value.sections.flatMap(section=>Array.isArray(section.items)?section.items:[]):value.body;
  if(!Array.isArray(excerpts))return false;
  const list=document.createElement("ol");
  for(const excerpt of excerpts){
    const cite=value.evidence.find(item=>excerpt?.evidenceIds?.includes(item.evidenceId));
    if(typeof excerpt?.text!=="string"||typeof cite?.ref?.segmentId!=="string"||!Number.isSafeInteger(cite.ref.revision))continue;
    const item=document.createElement("li"), quote=document.createElement("blockquote"), source=document.createElement("small");
    quote.textContent=excerpt.text;
    source.textContent="Source "+cite.ref.segmentId+" · revision "+cite.ref.revision;
    item.append(quote,source);list.append(item);
  }
  if(!list.children.length)return false;
  evidence.append(list);
  return true;
}
form.addEventListener("submit",async event=>{
  event.preventDefault();if(busy)return;
  busy=true;evidence.replaceChildren();
  try{
    const data=new FormData(form);
    const {status:code}=await askServer("login",{username:data.get("username"),password:data.get("password")});
    if(code!==200){message(code===429?"Too many attempts. Wait before retrying.":"Fictional sign-in was not accepted.");return;}
    const current=await askServer("session");
    account(current.value?.role);
    message("Use the rehearsal steps below.");
  }catch{message("Private sign-in is unavailable.");}
  finally{form.elements.password.value="";busy=false;}
});
workflow.addEventListener("click",async event=>{
  const action=event.target.closest("button[data-action]")?.dataset.action;
  if(!action||busy)return;
  evidence.replaceChildren();
  if(action==="notes-approve"&&!digest){message("Preview the Notes draft first.");return;}
  if(["notes-opt-in","notes-check"].includes(action)&&!/^[a-f0-9]{64}$/.test(proposal.value.trim())){
    message("Enter the rehearsal receipt first.");return;
  }
  const body=action==="notes-approve"?{digest,confirmation:"approve-this-recap"}:
    action==="notes-opt-in"?{proposalId:proposal.value.trim(),confirmation:"allow-fictional-notes-export"}:
    action==="notes-check"?{proposalId:proposal.value.trim()}:
    action==="consent"?{granted:true}:action==="reveal"?{action:"reveal-next-fixture-line"}:
    ["during","after"].includes(action)?{question:question.value.trim()}:{};
  if(["during","after"].includes(action)&&!body.question){message("Enter a question first.");return;}
  busy=true;
  try{
    const {status:code,value}=await askServer(action,body);
    if(code===401||code===404||code===204){account();question.value="";proposal.value="";digest=undefined;message("Signed out or rehearsal expired.");return;}
    if(code!==200){message("Not available. Check both participants’ approvals and the current step.");return;}
    if(action==="notes-preview"){
      digest=value.digest;
      const preview=document.createElement("p");preview.textContent=value.draft.body;evidence.append(preview);
    }
    if(action==="notes-approve")proposal.value=value.proposalId;
    const found=citations(value,action);
    message(found?(action==="recap"?"Cited recap. Nothing was saved.":"Cited excerpt."):(feedback[action]??"No supporting fictional evidence."));
  }catch{message("The private rehearsal is unavailable.");}
  finally{busy=false;}
});
if(location.origin===stage){
  void askServer("session").then(result=>account(result.value?.role)).catch(()=>message("Private rehearsal is unavailable."));
}else{
  form.hidden=true;message("This page runs only on the exact private VideoMeet origin.");
}
