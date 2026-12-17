import {DatabaseSync} from "node:sqlite";

// Isolated rehearsal only. Exact lookup metadata and the single full ledger
// document are replaced atomically, with the same version CAS for withdrawal.
export function openFictionalConsentCollection(path) {
  const db=new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS fictional_consent_ledger(
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, doc TEXT NOT NULL,
    room TEXT, epoch TEXT, revision INTEGER, expires INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS fictional_consent_exact
    ON fictional_consent_ledger(room,epoch,revision) WHERE room IS NOT NULL;`);
  const read=db.prepare("SELECT doc FROM fictional_consent_ledger WHERE id=?");
  const insert=db.prepare("INSERT INTO fictional_consent_ledger VALUES(?,?,?,?,?,?,?)");
  const replace=db.prepare(`UPDATE fictional_consent_ledger SET version=?,doc=?,room=?,epoch=?,revision=?,expires=?
    WHERE id=? AND version=?`);
  const exact=db.prepare(`SELECT doc FROM fictional_consent_ledger
    WHERE room=? AND epoch=? AND revision=? AND expires>?`);
  const args=doc=>[doc.version,JSON.stringify(doc),...(doc.finalized?.fictionalOwnerId ?
    [doc.roomId,doc.epoch,doc.finalized.revision,doc.finalized.expiresAt] : [null,null,null,null])];
  const parse=row=>row ? JSON.parse(row.doc) : null;
  return {
    findOne:({_id})=>parse(read.get(_id)),
    insertOne(doc){
      try {insert.run(doc._id,...args(doc));}
      catch(error) {
        if(error.errcode===1555)error.code=11000;
        throw error;
      }
    },
    replaceOne({_id,version},doc){
      if(doc._id!==_id)throw new TypeError("Consent room id is immutable");
      return {modifiedCount:replace.run(...args(doc),_id,version).changes};
    },
    findExactFictionalRecap({roomId,epoch,revision,now}){
      const doc=parse(exact.get(roomId,epoch,revision,now));
      if (!doc || doc.active || !doc.finalized) return null;
      return {roomId:doc.roomId,epoch:doc.epoch,tenantId:doc.tenantId,roster:doc.roster,
        revision:doc.finalized.revision,expiresAt:doc.finalized.expiresAt,fictionalOwnerId:doc.finalized.fictionalOwnerId};
    },
    close:()=>db.close(),
  };
}
