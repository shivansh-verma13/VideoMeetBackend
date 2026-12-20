// Private fictional lane only; use the driver Collection, not a generic
// wrapper that drops query operators. Keep the trusted fixture tenant fixed.
const id=x=>typeof x==="string" && /^[A-Za-z0-9_-]{1,128}$/.test(x);
export function scopeReviewedMongo(collection, tenantId) {
  if (!id(tenantId)) throw Error("invalid fictional tenant");
  const keyed=(query,fields={})=>{
    const encoded=query?._id;
    if (typeof encoded!=="string") throw Error("missing fixture key");
    const [tenant,room]=JSON.parse(encoded);
    if (tenant!==tenantId || !id(room) || encoded!==JSON.stringify([tenant,room])) throw Error("wrong fixture tenant");
    return {...query,...fields,tenantId};
  };
  return {
    findOne:query=>collection.findOne(keyed(query)),
    insertOne:doc=>collection.insertOne(keyed(doc)),
    replaceOne:(query,next)=>collection.replaceOne(keyed(query),keyed(next)),
    async findExactFictionalRecap({roomId,epoch,revision,now}) {
      if (!id(roomId) || !id(epoch) || !Number.isSafeInteger(revision) || revision<0 || !Number.isSafeInteger(now)) return null;
      const row=await collection.findOne({_id:JSON.stringify([tenantId,roomId]),tenantId,roomId,epoch,
        active:false,"finalized.revision":revision,"finalized.expiresAt":{$gt:now}},
      {projection:{tenantId:1,roomId:1,epoch:1,roster:1,"finalized.revision":1,"finalized.fictionalOwnerId":1,"finalized.expiresAt":1}});
      return row && {tenantId:row.tenantId,roomId:row.roomId,epoch:row.epoch,roster:row.roster,...row.finalized};
    },
    async listReviewedMeetingScopes({accountId,now,limit}) {
      if (!id(accountId) || !Number.isSafeInteger(now) || !Number.isSafeInteger(limit) ||
          limit<1 || limit>6 || typeof collection.find!=="function") return [];
      const rows=await collection.find({tenantId,roster:accountId,active:false,
        "finalized.fictionalOwnerId":{$type:"string"},"finalized.expiresAt":{$gt:now}},
        {maxTimeMS:1500,sort:{"finalized.expiresAt":-1,_id:1},limit,
         projection:{tenantId:1,roomId:1,epoch:1,roster:1,"finalized.revision":1,
           "finalized.fictionalOwnerId":1,"finalized.expiresAt":1}}).toArray();
      return rows.slice(0,limit).filter(row=>row.tenantId===tenantId &&
        Array.isArray(row.roster)&&row.roster.includes(accountId) && id(row.finalized?.fictionalOwnerId) &&
        Number.isSafeInteger(row.finalized.expiresAt)&&row.finalized.expiresAt>now)
        .map(row=>({tenantId,roomId:row.roomId,epoch:row.epoch,revision:row.finalized.revision}));
    },
    async findLatestFictionalRecap({accountId,now}) {
      if (!id(accountId) || !Number.isSafeInteger(now)) return null;
      const row=await collection.findOne({tenantId,roster:accountId,active:false,
        "finalized.fictionalOwnerId":{$type:"string"},"finalized.expiresAt":{$gt:now}},
        {sort:{"finalized.expiresAt":-1,_id:1},
        projection:{tenantId:1,roomId:1,epoch:1,roster:1,"finalized.revision":1,"finalized.fictionalOwnerId":1,"finalized.expiresAt":1}});
      if (!row || row.tenantId!==tenantId || !Array.isArray(row.roster) || !row.roster.includes(accountId)) return null;
      return {tenantId:row.tenantId,roomId:row.roomId,epoch:row.epoch,revision:row.finalized?.revision,
        expiresAt:row.finalized?.expiresAt};
    }
  };
}
