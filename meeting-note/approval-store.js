import { DatabaseSync } from 'node:sqlite';
import { isAbsolute } from 'node:path';
import { closeSync, openSync } from 'node:fs';
const MAX_TTL_MS=7*24*60*60*1000;
const ref=/^[A-Za-z0-9_-]{1,100}$/;

export function openMeetingApprovalStore({path, now=Date.now, ttlMs=24*60*60*1000, maxPerOwner=100, maxTotal=5000}){
  if(typeof path!=='string'||(path!==':memory:'&&!isAbsolute(path))||
      !Number.isSafeInteger(ttlMs)||ttlMs<60000||ttlMs>MAX_TTL_MS||
      !Number.isSafeInteger(maxPerOwner)||maxPerOwner<1||maxPerOwner>1000||
      !Number.isSafeInteger(maxTotal)||maxTotal<maxPerOwner||maxTotal>100000) throw Error('INVALID_APPROVAL_STORE');
  if(path!==':memory:'){
    // Ensure newly created DBs are private on POSIX; deploy in a private directory.
    const fd=openSync(path,'a',0o600);closeSync(fd);
  }
  const db=new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=2500;
    CREATE TABLE IF NOT EXISTS approved_meeting_exports (
      owner_id TEXT NOT NULL,
      proposal_id TEXT NOT NULL,
      snapshot TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id,proposal_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS approved_meeting_exports_expiry ON approved_meeting_exports(expires_at);
  `);
  const prune=db.prepare('DELETE FROM approved_meeting_exports WHERE expires_at <= ?');
  const get=db.prepare('SELECT snapshot FROM approved_meeting_exports WHERE owner_id=? AND proposal_id=? AND expires_at>?');
  const ownerCount=db.prepare('SELECT count(*) AS n FROM approved_meeting_exports WHERE owner_id=?');
  const totalCount=db.prepare('SELECT count(*) AS n FROM approved_meeting_exports');
  const put=db.prepare('INSERT INTO approved_meeting_exports(owner_id,proposal_id,snapshot,expires_at) VALUES(?,?,?,?)');
  function bound(s){return typeof s==='string'&&ref.test(s);}
  function saveApproved(row){
    if(!row||!bound(row.userId)||!bound(row.proposalId)||row.status!=='approved'||
        typeof row.title!=='string'||!row.title.trim()||row.title.length>120||
        typeof row.body!=='string'||!row.body.trim()||row.body.length>16000||
        !Array.isArray(row.sources)||row.sources.length>50||!row.sources.every(s=>bound(s?.meetingId)&&bound(s?.segmentId))||
        !Array.isArray(row.tasks)||row.tasks.length>20||!row.tasks.every(t=>typeof t==='string'&&t.trim()&&t.length<=300))
      throw Error('INVALID_APPROVAL');
    const {userId,proposalId,status,title,body}=row;
    const snapshot=JSON.stringify({userId,proposalId,status,title,body,sources:row.sources.map(({meetingId,segmentId})=>({meetingId,segmentId})),tasks:[...row.tasks]});
    if(Buffer.byteLength(snapshot,'utf8')>65536)throw Error('INVALID_APPROVAL');
    const time=now();
    db.exec('BEGIN IMMEDIATE');
    try{
      prune.run(time);
      const same=get.get(userId,proposalId,time);
      if(same){
        if(same.snapshot!==snapshot)throw Error('APPROVAL_CONFLICT');
      } else{
        if(ownerCount.get(userId).n>=maxPerOwner||totalCount.get().n>=maxTotal)throw Error('APPROVAL_CAPACITY');
        put.run(userId,proposalId,snapshot,time+ttlMs);
      }
      db.exec('COMMIT');
    }catch(error){db.exec('ROLLBACK');throw error;}
  }
  function readApproved(userId,proposalId){
    if(!bound(userId)||!bound(proposalId))return null;
    const row=get.get(userId,proposalId,now());
    return row?JSON.parse(row.snapshot):null;
  }
  return {saveApproved,readApproved,sweepExpired:()=>prune.run(now()).changes,close:()=>db.close()};
}
