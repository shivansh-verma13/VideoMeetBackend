import {DatabaseSync} from "node:sqlite";
import {createHash} from "node:crypto";

const hash=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safeId=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(value);
const milliseconds=value=>Number.isSafeInteger(value)&&value>=0;

// SQLite implementation of the localhost contract, can sit alongside the existing Notes
// approval fixture's file. No proofs, service keys, or transcript text stored.
export function openLocalNotesState(path) {
  const db=new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS notes_service_nonce (
      key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notes_service_nonce_ttl ON notes_service_nonce(expires_at);
    CREATE TABLE IF NOT EXISTS notes_handoff_scope (
      lookup TEXT PRIMARY KEY, room TEXT NOT NULL, epoch TEXT NOT NULL,
      revision INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS notes_handoff_scope_ttl ON notes_handoff_scope(expires_at);
  `);
  const claim=db.prepare("INSERT OR IGNORE INTO notes_service_nonce(key,expires_at) VALUES(?,?)");
  const pruneNonces=db.prepare("DELETE FROM notes_service_nonce WHERE expires_at<=?");
  const pruneScopes=db.prepare("DELETE FROM notes_handoff_scope WHERE expires_at<=?");
  const remember=db.prepare(`INSERT INTO notes_handoff_scope VALUES(?,?,?,?,?)
    ON CONFLICT(lookup) DO UPDATE SET expires_at=MAX(excluded.expires_at,expires_at)
    WHERE room=excluded.room AND epoch=excluded.epoch AND revision=excluded.revision`);
  const read=db.prepare(`SELECT room AS roomId,epoch,revision,expires_at AS expiresAt
    FROM notes_handoff_scope WHERE lookup=? AND expires_at>?`);
  const proposal=(owner,value)=>safeId(owner)&&typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
  return {
    consume({purpose,nonce,expiresAt,now}){
      if(!["prepare","read"].includes(purpose)||typeof nonce!=="string"||
          !/^[a-f0-9-]{36}$/.test(nonce)||!milliseconds(expiresAt)||!milliseconds(now)||
          expiresAt<=now||expiresAt-now>8_000)return false;
      // Unique insertion is atomic across clients; never implement as find then insert.
      return claim.run(hash(["fictional-notes-service-v1",purpose,nonce]),expiresAt).changes===1;
    },
    remember({owner,proposalId,recap,expiresAt,now}){
      if(!proposal(owner,proposalId)||!safeId(recap?.roomId)||!safeId(recap.epoch)||
          !milliseconds(recap.revision)||!milliseconds(expiresAt)||!milliseconds(now)||
          expiresAt<=now||expiresAt-now>300_000)return false;
      const exact={roomId:recap.roomId,epoch:recap.epoch,revision:recap.revision};
      if(hash(["fictional-export-v1",owner,exact])!==proposalId)return false;
      return remember.run(hash([owner,proposalId]),exact.roomId,exact.epoch,exact.revision,expiresAt).changes===1;
    },
    read({owner,proposalId,now}){
      if(!proposal(owner,proposalId)||!milliseconds(now))return null;
      const row=read.get(hash([owner,proposalId]),now);
      return row?{...row}:null;
    },
    purge(now){
      if(!milliseconds(now))throw new TypeError("A trusted clock is required");
      return {nonces:pruneNonces.run(now).changes,scopes:pruneScopes.run(now).changes};
    },
    close:()=>db.close(),
  };
}
