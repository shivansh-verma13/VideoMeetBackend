import {createMemoryCollection} from "./memory-collection.mjs";
import {createPublicReviewedHistory} from "./public-reviewed-history.mjs";
import {createRecapDrafts} from "./recap-drafts.mjs";

export const ROOM="11111111-1111-4111-8111-111111111111",EPOCH="22222222-2222-4222-8222-222222222222";
export const A="fictional-account-a",B="fictional-account-b",OUT="fictional-outsider";
export const LINES=[
  {segmentId:"s1",speakerId:A,text:"Hello, thanks for joining today."},
  {segmentId:"s2",speakerId:B,text:"Happy to be here. We agreed on the blue theme last week."},
  {segmentId:"s3",speakerId:A,text:"I'll send the signed copy by Friday."},
  {segmentId:"s4",speakerId:B,text:"Can we move the review to next Tuesday?"},
  {segmentId:"s5",speakerId:A,text:"Sounds fine."}
];
export async function fixture({segments=LINES,t0=1_000_000}={}){
  const clock={t:t0};
  const now=()=>clock.t;
  const historyCol=createMemoryCollection({now}),draftCol=createMemoryCollection({now});
  const baseHistory=createPublicReviewedHistory({enabled:true,collection:historyCol,now});
  await baseHistory.persistClosed({tenantId:"public-videomeet",roomId:ROOM,epoch:EPOCH,revision:segments.length,ownerId:A,closedAt:t0,
    participantIds:[A,B],approvals:[A,B].map(accountId=>({accountId,epoch:EPOCH,revision:segments.length})),segments});
  const recaps=createRecapDrafts({history:baseHistory,collection:draftCol,now});
  const actor=accountId=>({tenantId:"public-videomeet",accountId});
  const scope={roomId:ROOM,epoch:EPOCH};
  return {clock,now,baseHistory,historyCol,draftCol,recaps,actor,scope,history:recaps.guardHistory(baseHistory)};
}

