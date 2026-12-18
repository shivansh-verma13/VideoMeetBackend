import {DatabaseSync} from "node:sqlite";

// Isolated rehearsal only. Exact lookup metadata and the single full ledger
// document are replaced atomically, with the same version CAS for withdrawal.
export function openFictionalConsentCollection(path) {
  const db=new DatabaseSync(path,{timeout:2500});
  db.exec(`CREATE TABLE IF NOT EXISTS fictional_consent_ledger(
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, doc TEXT NOT NULL,
    room TEXT, epoch TEXT, revision INTEGER, expires INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS fictional_consent_exact
    ON fictional_consent_ledger(room,epoch,revision) WHERE room IS NOT NULL;
  CREATE TABLE IF NOT EXISTS fictional_latest_recap(
    account TEXT PRIMARY KEY, ledger_id TEXT NOT NULL
  );`);
  const read=db.prepare("SELECT doc FROM fictional_consent_ledger WHERE id=?");
  const insert=db.prepare("INSERT INTO fictional_consent_ledger VALUES(?,?,?,?,?,?,?)");
  const replace=db.prepare(`UPDATE fictional_consent_ledger SET version=?,doc=?,room=?,epoch=?,revision=?,expires=?
    WHERE id=? AND version=?`);
  const exact=db.prepare(`SELECT doc FROM fictional_consent_ledger
    WHERE room=? AND epoch=? AND revision=? AND expires>?`);
  const latest=db.prepare(`SELECT ledger.doc FROM fictional_latest_recap AS latest
    JOIN fictional_consent_ledger AS ledger ON ledger.id=latest.ledger_id
    WHERE latest.account=? AND ledger.expires>?`);
  const point=db.prepare(`INSERT INTO fictional_latest_recap(account,ledger_id) VALUES (?,?)
    ON CONFLICT(account) DO UPDATE SET ledger_id=excluded.ledger_id`);
  const transaction=operation=>{
    db.exec("BEGIN IMMEDIATE");
    try { const value=operation(); db.exec("COMMIT"); return value; }
    catch(error){db.exec("ROLLBACK");throw error;}
  };
  const args=doc=>[doc.version,JSON.stringify(doc),...(doc.finalized?.fictionalOwnerId ?
    [doc.roomId,doc.epoch,doc.finalized.revision,doc.finalized.expiresAt] : [null,null,null,null])];
  const parse=row=>row ? JSON.parse(row.doc) : null;
  const recap=doc=>{
    if (!doc || doc.active || !doc.finalized) return null;
    return {roomId:doc.roomId,epoch:doc.epoch,tenantId:doc.tenantId,roster:doc.roster,
      revision:doc.finalized.revision,expiresAt:doc.finalized.expiresAt,fictionalOwnerId:doc.finalized.fictionalOwnerId};
  };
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
      return transaction(()=>{
        const previous=parse(read.get(_id));
        if (previous?.version!==version) return {modifiedCount:0};
        const changes=replace.run(...args(doc),_id,version).changes;
        // Only the first seal advances the account pointer. Corrections do not
        // make older calls latest. Withdrawals clear metadata in the ledger row,
        // so a withdrawn pointer cannot reveal even older calls unexpectedly.
        if (changes===1 && previous.active && !doc.active && doc.finalized?.fictionalOwnerId) {
          for (const account of doc.roster) point.run(account,_id);
        }
        return {modifiedCount:changes};
      });
    },
    findExactFictionalRecap({roomId,epoch,revision,now}){
      return recap(parse(exact.get(roomId,epoch,revision,now)));
    },
    findLatestFictionalRecap({accountId,now}){
      return recap(parse(latest.get(accountId,now)));
    },
    close:()=>db.close(),
  };
}
