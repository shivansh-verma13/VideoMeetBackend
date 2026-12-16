export function createMeetingNoteTool({loadApproved, sendToNotes}) {
  return async function create_meeting_note(args, principal) {
    if (!principal?.userId) throw new Error('AUTH_REQUIRED');
    if (!args || Object.keys(args).length !== 1 || !/^[a-zA-Z0-9_-]{8,100}$/.test(args.proposalId ?? '')) throw new Error('INVALID_PROPOSAL');
    const approved = await loadApproved(principal.userId, args.proposalId);
    if (!approved || approved.userId !== principal.userId || approved.proposalId !== args.proposalId || approved.status !== 'approved') throw new Error('APPROVAL_REQUIRED');
    const {proposalId,title,body,sources} = approved;
    // The transport attaches verified, user-delegated credentials; caller input cannot choose an owner.
    return sendToNotes({proposalId,title,body,sources}, {principal,idempotencyKey:'meeting-note:v1:'+proposalId});
  };
}
