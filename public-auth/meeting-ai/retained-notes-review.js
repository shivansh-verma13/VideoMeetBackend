import {openFictionalExportApprovals} from "./private-reviewed-notes/persistent-export-approval.mjs";

const prefix="/meeting-ai/speech/notes-review";
const id=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(value);
const scope=b=>id(b.roomId)&&id(b.epoch)&&Number.isSafeInteger(b.revision)&&b.revision>=0;
const keys=(b,list)=>Object.keys(b).length===list.length&&list.every(k=>Object.hasOwn(b,k));

// Only the isolated authenticated loopback app can mount this review. A
// prepare check never creates a handoff proof, calls Notes, or saves a note.
export function mountRetainedNotesReview({app,path,requireLocalOrigin,parseSpeech,sessionUser,verifiedCallConsent,draftRetained,now,handoff}) {
  const store=openFictionalExportApprovals(path,{now,readCurrentRecap:(userId,expected)=>
    verifiedCallConsent.withExactFictionalOwnerRecap(userId,expected,async(principal,refs,snapshot,{expiresAt})=>{
      const draft=await draftRetained(principal,refs,"recap");
      if(draft.status!=="draft")return null;
      return {mode:"fictional-review",userId,recap:refs,expiresAt,title:"Fictional meeting recap",
        body:draft.sections.map(({title,items})=>title+"\n"+items.map(({text})=>text).join("\n")).join("\n\n"),
        sources:draft.evidence.map(({ref:{meetingId,segmentId}})=>({meetingId,segmentId})),
        segmentIds:snapshot.segments.map(({segmentId})=>segmentId)};
    })});
  const unavailable=res=>res.status(404).json({code:"notes_review_unavailable"});
  const metadata={mode:"fictional-review",handoffAvailable:false,saved:false};

  const route=(action,validate,execute)=>app.post(prefix+"/"+action,requireLocalOrigin,parseSpeech,async(req,res)=>{
    try {
      const user=await sessionUser(req);
      if(!user)return res.status(401).json({code:"authentication_required"});
      const b=req.body;
      if(!b||typeof b!=="object"||Array.isArray(b)||!validate(b))return res.status(400).json({code:"invalid_input"});
      store.purgeExpired();
      const result=await execute(user.id,b);
      return result?res.json({...result,...metadata}):unavailable(res);
    } catch {
      return res.status(503).json({code:"notes_review_unavailable"});
    }
  });
  const refs=["roomId","epoch","revision"];
  route("preview",b=>keys(b,refs)&&scope(b),(owner,b)=>store.previewRecap(owner,b));
  route("approve",b=>keys(b,[...refs,"digest","confirmation"])&&scope(b)&&
    b.confirmation==="approve-this-recap"&&typeof b.digest==="string"&&/^[a-f0-9]{64}$/.test(b.digest),
  (owner,b)=>store.approveRecap(owner,b,b.confirmation,b.digest));
  route("opt-in",b=>keys(b,[...refs,"proposalId","confirmation"])&&scope(b)&&id(b.proposalId)&&
    b.confirmation==="allow-fictional-notes-export",
  async(owner,b)=>await store.optIn(owner,b.proposalId,b,b.confirmation)&&{optedIn:true});
  route("prepare-check",b=>keys(b,["proposalId"])&&id(b.proposalId),
  async(owner,b)=>await store.readFictionalApproval(owner,b.proposalId)&&{eligibleForFictionalReview:true});
  route("revoke",b=>keys(b,["proposalId"])&&id(b.proposalId),(owner,b)=>store.revoke(owner,b.proposalId)&&{revoked:true});
  if (handoff) {
    handoff.registerApprovalReader(store.readFictionalApproval);
    route("prepare",b=>keys(b,["proposalId"])&&id(b.proposalId),async(owner,b)=>{
      const current=await store.readFictionalApproval(owner,b.proposalId);
      if(!current)return null;
      const prepared=await handoff.prepare(owner,b.proposalId,current.recap);
      return prepared && {preparation:prepared,fictionalHandoffAvailable:true};
    });
  }
  return store.close;
}
