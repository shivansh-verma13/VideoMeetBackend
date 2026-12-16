const {randomUUID}=require('node:crypto');
const {searchLocal,followUp}=require('./retrieval.cjs');

// Internal offline demo. Actor IDs, roster and fixtures must come from a trusted
// server adapter. Never mount behind a client-controlled actor ID or dataset tag.
function createLifecycle({enabled=false,ownerId,participants=[],prior,current,rank=searchLocal}={}){
 const roster=new Set(participants);
 const grants=new Set();
 let phase='before',revoked=false,currentDraft=null,shown=0;
 const copy=x=>structuredClone(x);
 const known=x=>{if(!enabled)throw Error('disabled');if(!roster.has(x))throw Error('not_participant');};
 const owner=x=>{known(x);if(x!==ownerId)throw Error('not_owner');};
 const ready=()=>{if(revoked||!roster.size||grants.size!==roster.size)throw Error('consent_required');};
 const at=p=>{if(phase!==p)throw Error('phase_mismatch');};
 const checkFixture=f=>{if(!f||f.dataset!=='fictional'||!Number.isSafeInteger(f.revision)||f.revision<1||!Array.isArray(f.segments))throw Error('fixture_required');};
 const rankExact=(query,rows)=>{
  const key=s=>JSON.stringify([s.meetingId,s.segmentId]);
  const allowed=new Map(rows.map(s=>[key(s),s]));
  const returned=new Set();
  return rank(query,copy(rows)).flatMap(hit=>{
   if(!hit?.source)return [];
   const id=key(hit.source), s=allowed.get(id);
   if(!s||returned.has(id))return [];
   returned.add(id);
   return [{...hit,excerpt:s.text,source:{meetingId:s.meetingId,segmentId:s.segmentId}}];
  });
 };
 const locate=(f,rows)=>rows.slice(0,5).map(({excerpt,source})=>({excerpt,source:{...source,revision:f.revision}}));
 if(enabled){
  if(roster.size<2||!roster.has(ownerId))throw Error('roster_required');
  checkFixture(current);current=copy(current);if(prior)prior=copy(prior);
 }
 return Object.freeze({
  consent(actor,decision){
   known(actor);
   if(decision===false){grants.delete(actor);revoked=true;currentDraft=null;shown=0;return;}
   if(decision!==true||revoked||phase!=='before')throw Error('consent_closed');
   grants.add(actor);
  },
  before(actor,query,scopedRows=prior?.segments){
   owner(actor);at('before');
   if(!prior||prior.ownerId!==ownerId||prior.consent!=='granted')return [];
   checkFixture(prior);return locate(prior,rankExact(query,scopedRows));
  },
  start(actor){owner(actor);at('before');ready();phase='during';},
  advanceFixture(actor){
   owner(actor);at('during');ready();shown=Math.min(shown+1,current.segments.length);
  },
  visibleDuring(actor,scopedRows=current.segments){
   known(actor);at('during');ready();
   return copy(scopedRows.slice(0,shown));
  },
  during(actor,query,scopedRows=current.segments){
   known(actor);at('during');ready();
   return locate(current,rankExact(query,scopedRows.slice(0,shown)));
  },
  end(actor){owner(actor);at('during');phase='after';},
  draft(actor,query,scopedRows=current.segments){
   owner(actor);at('after');ready();
   const d=followUp({query,segments:scopedRows.slice(0,shown),rank:rankExact,proposalId:randomUUID()});
   currentDraft=d.status==='proposed'?{...d.proposal,revision:current.revision}:null;
   return currentDraft?{status:'proposed',proposal:copy(currentDraft),saved:false}:d;
  },
  reject(actor,{proposalId}={}){
   owner(actor);at('after');ready();
   if(!currentDraft||currentDraft.proposalId!==proposalId)throw Error('explicit_approval_required');
   currentDraft=null;
   return {status:'rejected',saved:false};
  },
  approve(actor,{proposalId,approved}={}){
   owner(actor);at('after');ready();
   if(approved!==true||!currentDraft||currentDraft.proposalId!==proposalId)throw Error('explicit_approval_required');
   const result=copy(currentDraft);currentDraft=null;
   return {status:'approved_for_preview',proposal:result,saved:false};
  }
 });
}
module.exports={createLifecycle};
