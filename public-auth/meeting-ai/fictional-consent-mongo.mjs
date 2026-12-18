// Private fictional staging only. Do not share collections or credentials
// with Notes, VideoMeet production, or the read-only vector fixture.
export const STAGING_LEDGER_DB = "videomeet_ai_staging";
const ROWS = "fictional_consent_v1";
const LATEST = "fictional_latest_recap_v1";
const LEASE_MS = 2 * 60 * 60 * 1000;
const readOptions = {readPreference:"primary", readConcern:{level:"majority"}};
const writeOptions = {writeConcern:{w:"majority"}};

export async function openFictionalMongoConsentCollection(client, {database, now=Date.now, deadline=Infinity}={}) {
  if (database !== STAGING_LEDGER_DB || (deadline!==Infinity && !Number.isSafeInteger(deadline))) throw new Error("Invalid isolated fictional ledger database");
  const db=client.db(database);
  const rows=db.collection(ROWS), latest=db.collection(LATEST);
  await rows.createIndex({roomId:1,epoch:1,"finalized.revision":1},{name:"exact_fictional_recap"});
  await rows.createIndex({purgeAt:1},{expireAfterSeconds:0,name:"consent_expiry"});
  await latest.createIndex({purgeAt:1},{expireAfterSeconds:0,name:"latest_expiry"});

  const decorate=(doc,previous)=>{
    const t=now(), seal=doc.finalized?.fictionalOwnerId ? doc.finalized.expiresAt : null;
    return {...doc,purgeAt:new Date(Math.min(deadline,seal ?? (doc.active
      ? previous?.purgeAt?.getTime() ?? t+LEASE_MS : t+LEASE_MS)))};
  };
  const current=(doc,t)=>doc && doc.purgeAt?.getTime()>t ? doc : null;
  const recap=(doc,t)=>!doc?.active && doc?.finalized?.fictionalOwnerId && doc.finalized.expiresAt>t ? {
    roomId:doc.roomId,tenantId:doc.tenantId,epoch:doc.epoch,roster:doc.roster,
    fictionalOwnerId:doc.finalized.fictionalOwnerId,revision:doc.finalized.revision,
    expiresAt:doc.finalized.expiresAt,
  } : null;

  return {
    async findOne({_id}) {
      return current(await rows.findOne({_id},readOptions),now());
    },
    insertOne:doc=>rows.insertOne(decorate(doc),writeOptions),
    async replaceOne({_id,version},doc) {
      if (doc._id!==_id || doc.version!==version+1) throw new TypeError("Invalid consent ledger replacement");
      return client.withSession(session=>session.withTransaction(async ()=>{
        const previous=current(await rows.findOne({_id,version},{session}),now());
        if (!previous) return {modifiedCount:0};
        const next=decorate(doc,previous);
        const {modifiedCount}=await rows.replaceOne({_id,version},next,{session});
        if (modifiedCount===1 && previous.active && !next.active && next.finalized?.fictionalOwnerId) {
          // Replace, never query "most recent nonwithdrawn". A withdrawal
          // must not reveal an older call. Corrections must not reorder calls.
          for (const account of next.roster) {
            await latest.replaceOne({_id:account},{_id:account,ledgerId:_id,purgeAt:next.purgeAt},{session,upsert:true});
          }
        }
        return {modifiedCount};
      },{readPreference:"primary",readConcern:{level:"snapshot"},writeConcern:{w:"majority"}}));
    },
    async findExactFictionalRecap({roomId,epoch,revision,now:t}) {
      const doc=await rows.findOne({roomId,epoch,active:false,"finalized.revision":revision,
        "finalized.expiresAt":{$gt:t}},readOptions);
      return recap(doc,Math.max(t,now()));
    },
    async findLatestFictionalRecap({accountId,now:t}) {
      const pointer=await latest.findOne({_id:accountId,purgeAt:{$gt:new Date(t)}},readOptions);
      if (!pointer) return null;
      const doc=await rows.findOne({_id:pointer.ledgerId,roster:accountId},readOptions);
      return recap(doc,Math.max(t,now()));
    },
  };
}
