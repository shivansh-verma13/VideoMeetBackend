// Query only the trusted meeting repository scoped by owner. A client cannot supply an owner or consent record.
export function makeExportEvidenceVerifier({loadMeeting}){
  return async function verifyEvidence(actor, refs){
    if(typeof actor?.userId!=='string'||!actor.userId||!Array.isArray(refs)||refs.length>50)return false;
    const meetings=new Map();
    for(const ref of refs){
      if(typeof ref?.meetingId!=='string'||typeof ref.segmentId!=='string')return false;
      if(!meetings.has(ref.meetingId))meetings.set(ref.meetingId,await loadMeeting({ownerId:actor.userId,meetingId:ref.meetingId}));
      const meeting=meetings.get(ref.meetingId);
      if(!meeting||meeting.ownerId!==actor.userId||meeting.meetingId!==ref.meetingId||
          meeting.consent?.status!=='granted'||!Array.isArray(meeting.consent.purposes)||!meeting.consent.purposes.includes('export')||
          !Array.isArray(meeting.segments)||!meeting.segments.some(segment=>segment?.segmentId===ref.segmentId))return false;
    }
    return true;
  };
}
export function readExportEligibleApproval({readApproved,verifyEvidence}){
  return async (userId,proposalId)=>{
    const row=await readApproved(userId,proposalId);
    if(!row||row.userId!==userId||row.proposalId!==proposalId)return null;
    return await verifyEvidence({userId},row.sources)===true?row:null;
  };
}
