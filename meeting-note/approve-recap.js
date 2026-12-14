import {randomUUID} from 'node:crypto';
export const APPROVE_RECAP_PATH='/auth/meeting-note-export/approve';
const ref=/^[a-zA-Z0-9_-]{1,100}$/;
function safeRef(s){return typeof s==='string'&&ref.test(s);}
export function createApproveMeetingRecapHandler({videoOrigin,resolveVideoSession,verifyEvidence,saveApproved,newProposalId=randomUUID}){
  const origin=new URL(videoOrigin);
  if(origin.protocol!=='https:'||origin.origin!==videoOrigin)throw new Error('INVALID_ORIGIN');
  return async(req,res)=>{
    const send=(code,data)=>{res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
    if(req.url!==APPROVE_RECAP_PATH||req.method!=='POST')return send(404,{error:'NOT_FOUND'});
    if(req.headers.origin!==videoOrigin||req.headers['x-videomeet-request']!=='1')return send(403,{error:'FORBIDDEN'});
    if((req.headers['content-type']??'').split(';')[0]!=='application/json')return send(415,{error:'JSON_REQUIRED'});
    try{
      const actor=await resolveVideoSession(req);
      if(!safeRef(actor?.userId))return send(401,{error:'VIDEOMEET_SIGN_IN_REQUIRED'});
      const chunks=[];let length=0;
      for await(const chunk of req){length+=chunk.length;if(length>65536)return send(413,{error:'PAYLOAD_TOO_LARGE'});chunks.push(chunk);}
      let draft;
      try{draft=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return send(400,{error:'INVALID_REQUEST'});}
      if(!draft||Array.isArray(draft)||Object.keys(draft).sort().join(',')!=='body,sources,tasks,title'||
          typeof draft.title!=='string'||!draft.title.trim()||draft.title.length>120||
          typeof draft.body!=='string'||!draft.body.trim()||draft.body.length>16000||
          !Array.isArray(draft.sources)||draft.sources.length>50||
          !draft.sources.every(s=>s&&Object.keys(s).sort().join(',')==='meetingId,segmentId'&&safeRef(s.meetingId)&&safeRef(s.segmentId))||
          !Array.isArray(draft.tasks)||draft.tasks.length>20||
          !draft.tasks.every(s=>typeof s==='string'&&s.trim()&&s.length<=300))return send(400,{error:'INVALID_REQUEST'});
      const sources=draft.sources.map(({meetingId,segmentId})=>({meetingId,segmentId}));
      if(await verifyEvidence(actor,sources)!==true)return send(403,{error:'EVIDENCE_UNAVAILABLE'});
      const proposalId=newProposalId();
      if(!safeRef(proposalId)||proposalId.length<8)throw new Error('INVALID_PROPOSAL_ID');
      await saveApproved({proposalId,userId:actor.userId,status:'approved',title:draft.title.trim(),body:draft.body,sources,tasks:[...draft.tasks]});
      return send(201,{proposalId});
    }catch{return send(500,{error:'APPROVAL_UNAVAILABLE'});}
  };
}
