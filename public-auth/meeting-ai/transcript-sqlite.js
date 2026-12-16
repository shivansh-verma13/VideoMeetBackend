import {DatabaseSync} from "node:sqlite";
// Minimal collection contract for this local pilot. Text stays in a separate SQLite file.
export function openTranscriptCollection(path){
 const db=new DatabaseSync(path);
 db.exec("CREATE TABLE IF NOT EXISTS fixture_transcripts (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
 const select=db.prepare("SELECT body FROM fixture_transcripts WHERE id=?");
 const insert=db.prepare("INSERT OR IGNORE INTO fixture_transcripts(id, body) VALUES(?,?)");
 const update=db.prepare("UPDATE fixture_transcripts SET body=? WHERE id=? AND body=?");
 return {
  findOne({_id}){const row=select.get(_id);return row?JSON.parse(row.body):null;},
  insertOne(doc){if(!insert.run(doc._id,JSON.stringify(doc)).changes)throw Object.assign(Error("Scope exists"),{code:11000});},
  updateOne(query,{$set}){
   const old=select.get(query._id)?.body;
   if(!old)return {modifiedCount:0};
   const row=JSON.parse(old);
   if(row.generation!==query.generation||row.enabled!==query.enabled||
    (query.revision&&!(row.revision<query.revision.$lt)))return {modifiedCount:0};
   return {modifiedCount:Number(update.run(JSON.stringify({...row,...$set}),query._id,old).changes)};
  },
  close(){db.close();}
 };
}
