/**
 * One Mongo document per beta budget. The update and its capacity test execute
 * together, including when two app processes use separate Mongo connections.
 * Only IDs and server-clock deadlines are stored, never provider credentials.
 */
export async function openRelayLedger(collection, budgetId) {
  if (typeof budgetId !== "string" || !/^[a-z0-9-]{1,64}$/.test(budgetId)) {
    throw new TypeError("Invalid relay budget ID");
  }
  const writeConcern = {w: "majority"};
  try {
    await collection.updateOne({_id: budgetId}, {$setOnInsert: {leases: []}}, {upsert: true, writeConcern});
  } catch (error) {
    if (error?.code !== 11000) throw error;
  }
  const live = {
    $filter: {input: "$leases", as: "lease", cond: {$gt: ["$$lease.until", "$$NOW"]}},
  };
  return {
    async reserve({userId, slots, holdMs}) {
      if (typeof userId !== "string" || !userId || userId.length > 128
          || !Number.isSafeInteger(slots) || slots < 1 || slots > 100
          || !Number.isSafeInteger(holdMs) || holdMs < 1 || holdMs > 86_400_000) {
        throw new TypeError("Invalid relay reservation");
      }
      const account = {$literal: userId};
      const row = await collection.findOneAndUpdate({
        _id: budgetId,
        $expr: {$and: [
          {$lt: [{$size: live}, slots]},
          {$not: [{$in: [account, {$map: {input: live, as: "lease", in: "$$lease.account"}}]}]},
        ]},
      }, [
        {$set: {leases: {$concatArrays: [live, [{
          account, until: {$dateAdd: {startDate: "$$NOW", unit: "millisecond", amount: holdMs}},
        }]]}}},
      ], {returnDocument: "after", projection: {_id: 1}, writeConcern});
      return row !== null;
    },
  };
}
