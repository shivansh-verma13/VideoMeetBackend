import {createHash} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {createCurrentExportApprovalReader} from "./read-export-approval.mjs";

const safeRef = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
const validScope = ref => safeRef(ref?.roomId) && safeRef(ref.epoch) &&
  Number.isSafeInteger(ref.revision) && ref.revision >= 0;
const scopeOf = ({roomId, epoch, revision}) => ({roomId, epoch, revision});
const sameScope = (a,b) => a?.roomId===b.roomId && a.epoch===b.epoch && a.revision===b.revision;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Review-only SQLite state; no transcript, recap text, Notes identity or secret
 * is persisted here. Only trusted server callers may use this adapter. The
 * callback must materialize the canonical recap from exact, currently authorized
 * retained evidence (including all participant consent), never request content.
 * No browser route, service endpoint, or production reader is registered here.
 */
export function openFictionalExportApprovals(path, {readCurrentRecap, now=Date.now}={}) {
  if (typeof readCurrentRecap !== "function") throw new TypeError("Invalid review approval configuration");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS fictional_export_approvals (
    proposal TEXT PRIMARY KEY, owner TEXT NOT NULL, room TEXT NOT NULL, epoch TEXT NOT NULL,
    revision INTEGER NOT NULL, digest TEXT NOT NULL, expires INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('approved','opted_in','revoked'))
  ); CREATE INDEX IF NOT EXISTS fictional_export_expiry ON fictional_export_approvals(expires);`);
  const insert=db.prepare(`INSERT OR IGNORE INTO fictional_export_approvals VALUES (?, ?, ?, ?, ?, ?, ?, 'approved')`);
  const get=db.prepare(`SELECT proposal, owner, room AS roomId, epoch, revision, digest, expires, state
    FROM fictional_export_approvals WHERE owner=? AND proposal=? AND expires>?`);
  const opt=db.prepare(`UPDATE fictional_export_approvals SET state='opted_in'
    WHERE owner=? AND proposal=? AND expires>? AND state IN ('approved','opted_in')`);
  const revoke=db.prepare(`UPDATE fictional_export_approvals SET state='revoked'
    WHERE owner=? AND proposal=? AND expires>? AND state IN ('approved','opted_in')`);
  const purge=db.prepare(`DELETE FROM fictional_export_approvals WHERE expires<=?`);
  return createFictionalExportApprovals({
    get: (owner,proposal,time)=>get.get(owner,proposal,time),
    insert: row=>insert.run(row.proposal,row.owner,row.roomId,row.epoch,row.revision,row.digest,row.expires),
    optIn: (owner,proposal,time)=>opt.run(owner,proposal,time).changes===1,
    revoke: (owner,proposal,time)=>revoke.run(owner,proposal,time).changes===1,
    purge: time=>purge.run(time).changes,
    close:()=>db.close(),
  },{readCurrentRecap,now});
}

// Shared approval policy. The repository stores metadata only and its opt-in
// and revoke operations must guard expiration and state in the same write.
export function createFictionalExportApprovals(repository,{readCurrentRecap,now=Date.now}={}) {
  if (typeof readCurrentRecap !== "function") throw new TypeError("Invalid review approval configuration");
  const rowFor=(owner,proposal)=>safeRef(owner)&&safeRef(proposal)?repository.get(owner,proposal,now()):null;

  async function canonical(owner, refs) {
    const result=await readCurrentRecap(owner,refs);
    if (result?.mode!=="fictional-review" || result.userId!==owner || !sameScope(result.recap,refs) ||
        !Number.isSafeInteger(result.expiresAt) || result.expiresAt<=now() ||
        !Array.isArray(result.segmentIds) || result.segmentIds.length>80 ||
        !Array.isArray(result.sources) || !result.sources.length || result.sources.length>50 ||
        typeof result.title!=="string" || !result.title.trim() || result.title.length>120 ||
        typeof result.body!=="string" || !result.body.trim() || result.body.length>16_000) return null;
    const possible=new Set(result.segmentIds), seen=new Set(), sources=[];
    for (const source of result.sources) {
      if (source?.meetingId!==refs.roomId || !safeRef(source.segmentId) ||
          !possible.has(source.segmentId) || seen.has(source.segmentId)) return null;
      seen.add(source.segmentId);
      sources.push({meetingId:refs.roomId,segmentId:source.segmentId});
    }
    const draft={title:result.title.trim(),body:result.body,sources};
    return {draft,segments:[...seen].map(segmentId=>({segmentId})),expiresAt:result.expiresAt,digest:digest(draft)};
  }

  async function previewRecap(owner, refs) {
    if (!safeRef(owner) || !validScope(refs)) return null;
    const current=await canonical(owner,scopeOf(refs));
    return current && {draft:current.draft, digest:current.digest, expiresAt:current.expiresAt};
  }

  async function approveRecap(owner, refs, confirmation, expectedDigest) {
    if (!safeRef(owner) || !validScope(refs) || confirmation!=="approve-this-recap") return null;
    const recap=scopeOf(refs);
    const current=await canonical(owner,recap);
    if (!current || current.digest!==expectedDigest) return null;
    const proposalId=digest(["fictional-export-v1",owner,recap]);
    const expiresAt=current.expiresAt;
    if (expiresAt<=now()) return null;
    await repository.insert({proposal:proposalId,owner,...recap,digest:current.digest,expires:expiresAt});
    const stored=await rowFor(owner,proposalId);
    if (!stored || stored.state==="revoked" || stored.digest!==current.digest) return null;
    return {proposalId,recap,expiresAt:stored.expires,exportOptIn:stored.state==="opted_in",saved:false,mode:"fictional-review"};
  }

  async function validateCurrent(row) {
    if (!row || row.state==="revoked") return null;
    const current=await canonical(row.owner,scopeOf(row));
    return current?.digest===row.digest ? current : null;
  }

  async function optIn(owner, proposalId, refs, confirmation) {
    if (!validScope(refs) || confirmation!=="allow-fictional-notes-export") return false;
    const row=await rowFor(owner,proposalId);
    if (!row || !sameScope(row,refs) || !await validateCurrent(row)) return false;
    return repository.optIn(owner,proposalId,now());
  }

  // A fresh reader is constructed per operation so concurrent reads never share
  // mutable state. Recheck the persisted grant after the asynchronous evidence read.
  async function readFictionalApproval(owner, proposalId) {
    const lookup=await rowFor(owner,proposalId);
    if (lookup?.state!=="opted_in") return null;
    const current=await validateCurrent(lookup);
    const latest=await rowFor(owner,proposalId);
    if (!current || latest?.state!=="opted_in") return null;
    const recap=scopeOf(lookup);
    return createCurrentExportApprovalReader({
      loadApproval:()=>({userId:owner,proposalId,status:"approved",recap,...current.draft}),
      readExportEvidence:()=>({userId:owner,...recap,exportAllowed:true,segments:current.segments}),
    })(owner,proposalId);
  }

  return {previewRecap,approveRecap,optIn,readFictionalApproval,
    revoke:(owner,proposalId)=>safeRef(owner)&&safeRef(proposalId)&&repository.revoke(owner,proposalId,now()),
    purgeExpired:()=>repository.purge(now()),
    close:()=>repository.close()};
}
