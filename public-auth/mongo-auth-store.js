import { MongoClient } from "mongodb";
import { randomUUID } from "node:crypto";

// Deliberately fixed: this workstream must never select a Notes or production DB.
export const DATABASE_NAME = "videomeet_staging";

export const PUBLIC_DATABASE_NAME = "videomeet_public";

export async function openMongoAuthStore(uri, {mode = "staging"} = {}) {
  if (mode !== "staging" && mode !== "public") throw new Error("Invalid account storage role.");
  const target = new URL(uri);
  if (mode === "public" && (target.pathname !== "/videomeet_public" ||
      (!uri.startsWith("mongodb+srv://") && target.hostname !== "127.0.0.1"))) {
    throw new Error("A separate VideoMeet public database is required.");
  }
  const hosted = uri.startsWith("mongodb+srv://");
  if (hosted) {
    const endpoint = new URL(uri);
    if (!endpoint.hostname.endsWith(".mongodb.net") ||
        [...endpoint.searchParams.keys()].some((key) =>
          !["appname","retrywrites","w","authsource"].includes(key.toLowerCase()))) {
      throw new Error("Expected a standard Atlas SRV connection string.");
    }
  }
  const client = new MongoClient(uri, {
    ...(hosted && { tls: true }),
    serverSelectionTimeoutMS: 5000, waitQueueTimeoutMS: 3000,
    socketTimeoutMS: 5000, maxPoolSize: 12, promoteBuffers: true,
  });
  try {
    await client.connect();
    const db = client.db(mode === 'public' ? PUBLIC_DATABASE_NAME : DATABASE_NAME);
    const accounts = db.collection("accounts");
    const sessions = db.collection("sessions");
    const attempts = db.collection("attempts");
    const guards = db.collection("auth_guards");
    const reviewedHistory = db.collection("public_reviewed_history");
    const reviewedVectors = db.collection("public_reviewed_vectors");
    const recapDrafts = db.collection("public_recap_drafts");
    await accounts.createIndex({ id: 1 }, { unique: true });
    await sessions.createIndex({ expires: 1 }, { expireAfterSeconds: 0 });
    await sessions.createIndex({ id: 1 });
    await attempts.createIndex({ until: 1 }, { expireAfterSeconds: 0 });
    for (const _id of ["attempts", "sessions"]) {
      await guards.updateOne({ _id }, { $setOnInsert: { revision: 0 } }, { upsert: true });
    }

    const transaction = (fn) => client.withSession((session) =>
      session.withTransaction(() => fn({ session }), { timeoutMS: 7000 }));
    const lock = (name, opts) => guards.updateOne({ _id: name }, { $inc: { revision: 1 } }, opts);
    const sessionFilter = (key, now) => ({ _id: key, expires: { $gt: new Date(now) } });

    return {
      async openPublicReviewedHistory({now=Date.now,retentionMs,semantic}={}) {
        if (mode!=="public") throw Error("Only public accounts can retain public reviewed history.");
        const {createPublicReviewedHistory}=await import("./meeting-ai/public-reviewed-history.mjs");
        let atlas,atlasFailure="encoder-unavailable";
        if(semantic) {
          try {
            const {createAtlasReviewedVectors}=await import("./meeting-ai/atlas-reviewed-vectors.mjs");
            const candidate=createAtlasReviewedVectors({collection:reviewedVectors,historyCollection:reviewedHistory,
              semantic,transaction,now});
            await candidate.ensure();
            atlas=candidate;
            atlas.startProbe();
          } catch (error) {
            atlasFailure=error?.code===13?"permission-denied":"provisioning-unavailable";
            console.warn("Atlas vector index unavailable.",{reason:atlasFailure,
              code:Number.isSafeInteger(error?.code)?error.code:undefined});
          }
        }
        const history=createPublicReviewedHistory({enabled:true,collection:reviewedHistory,now,retentionMs,
          insertReviewedRow:row=>transaction(async opts=>{
            // A write to each existing account serializes retained receipts with deletion.
            for (const participantId of row.participantIds) {
              const touched=await accounts.updateOne({id:participantId},{$inc:{meetingHistoryWrites:1}},opts);
              if (!touched.matchedCount) return null;
            }
            const inserted=await reviewedHistory.insertOne(atlas?{...row,vectorVersion:1}:row,opts);
            if(atlas)await atlas.write(row,opts);
            return inserted;
          }),
          revokeRow:(filter,update)=>transaction(async opts=>{
            const result=await reviewedHistory.updateOne(filter,update,opts);
            if(result.matchedCount){
              await reviewedVectors.deleteMany({tenantId:filter.tenantId,
                roomId:filter.roomId,epoch:filter.epoch},opts);
              // Always, whatever the recap switch says: earlier drafts quote these lines.
              await recapDrafts.deleteMany({tenantId:filter.tenantId,roomId:filter.roomId},opts);
            }
            return result;
          }),
        });
        await history.ensureIndexes();
        return Object.freeze({...history,atlas,atlasFailure});
      },
      async openPublicRecapDrafts({history,now=Date.now}={}) {
        if (mode!=="public") throw Error("Only public accounts can keep public recap drafts.");
        const {createRecapDrafts}=await import("./meeting-ai/recap-drafts.mjs");
        const recaps=createRecapDrafts({history,collection:recapDrafts,now,
          // Writing the saved-lines row serializes this insert with removal and account deletion.
          insertDraft:draft=>transaction(async opts=>{
            const touched=await reviewedHistory.updateOne({
              _id:JSON.stringify([draft.tenantId,draft.roomId]),tenantId:draft.tenantId,roomId:draft.roomId,
              epoch:draft.epoch,revision:draft.revision,participantIds:draft.accountId,state:"retained",
              expiresAt:{$gt:now()}},{$inc:{draftWrites:1}},opts);
            return touched.matchedCount ? recapDrafts.insertOne(draft,opts) : null;
          }),
        });
        await recaps.ensureIndexes();
        return recaps;
      },
      async openPublicRelayLedger(id) {
        if (mode!=="public") throw Error("Only public account storage can manage the public relay budget.");
        const {openRelayLedger}=await import("./relay-ledger.js");
        return openRelayLedger(db.collection("public_relay_budget"),id);
      },
      async openPublicSocketTicketStore() {
        if (mode!=="public") throw Error("Only public account storage can manage public socket tickets.");
        const {openNetlifyTicketStore}=await import("./netlify-call-tickets.js");
        return openNetlifyTicketStore(db.collection("public_socket_tickets"));
      },
      async openBetaLedger(id) {
        if (mode !== "staging") throw new Error("Public accounts cannot open the private relay ledger.");
        const { openRelayLedger } = await import("./relay-ledger.js");
        return openRelayLedger(db.collection("beta_relay_budget"), id);
      },
      async account(key) {
        const row = await accounts.findOne({ _id: key });
        return row && { user: { id: row.id, username: row.username }, salt: row.salt, expected: row.expected };
      },
      async signup(key, username, salt, expected) {
        const id = randomUUID();
        const claimed = await accounts.updateOne({ _id: key },
          { $setOnInsert: { id, username, salt, expected, recovery: [], version: 0 } }, { upsert: true });
        return claimed.upsertedCount ? { id, username } : null;
      },
      attempt(key, now, window, limit) {
        return transaction(async (opts) => {
          await lock("attempts", opts);
          const time = new Date(now);
          const previous = await attempts.findOne({ _id: key, until: { $gt: time } }, opts);
          if (previous) {
            if (previous.count >= limit) return false;
            await attempts.updateOne({ _id: key }, { $inc: { count: 1 } }, opts);
            return true;
          }
          if (await attempts.countDocuments({ until: { $gt: time } }, { ...opts, limit: 10000 }) >= 10000) return false;
          await attempts.updateOne({ _id: key },
            { $set: { until: new Date(now + window), count: 1 } }, { ...opts, upsert: true });
          return true;
        });
      },
      async session(key, now) {
        const row = await sessions.findOne(sessionFilter(key, now));
        return row && { id: row.id, username: row.username };
      },
      addSession(key, user, expires, now, verification) {
        return transaction(async (opts) => {
          await lock("sessions", opts);
          if (verification) {
            // Serialize with a concurrent password reset for this account.
            const touched = await accounts.updateOne(
              { _id: verification.key, id: user.id, expected: verification.expected },
              { $inc: { version: 1 } }, opts);
            if (!touched.matchedCount) return false;
          }
          if (await sessions.countDocuments({ expires: { $gt: new Date(now) } }, { ...opts, limit: 1000 }) >= 1000) return false;
          await sessions.insertOne({ _id: key, id: user.id, username: user.username, expires: new Date(expires) }, opts);
          return true;
        });
      },
      replaceRecoveryCodes(key, userId, oldHash, tokenKey, time, digests) {
        return transaction(async (opts) => {
          // A real write to the session conflicts with concurrent logout.
          const touched = await sessions.updateOne({ ...sessionFilter(tokenKey, time), id: userId },
            { $inc: { recoveryWrites: 1 } }, opts);
          if (!touched.matchedCount) return false;
          const updated = await accounts.updateOne({ _id: key, id: userId, expected: oldHash },
            { $set: { recovery: digests } }, opts);
          return Boolean(updated.matchedCount);
        });
      },
      async remainingRecoveryCodes(userId) {
        const row = await accounts.findOne({ id: userId }, { projection: { recovery: 1 } });
        return row?.recovery.length ?? 0;
      },
      resetWithRecoveryCode(key, digest, salt, expected) {
        return transaction(async (opts) => {
          const updated = await accounts.findOneAndUpdate({ _id: key, recovery: digest },
            { $set: { salt, expected, recovery: [] } }, opts);
          if (!updated) return false;
          await sessions.deleteMany({ id: updated.id }, opts);
          return true;
        });
      },
      ...(mode === "public" && { deleteAccount(key,userId,expected,sessionId,now) {
        return transaction(async (opts) => {
          await lock("sessions",opts);
          const active = await sessions.updateOne({...sessionFilter(sessionId,now),id:userId},
            {$inc:{deleteWrites:1}},opts);
          // No write has occurred to account or sessions if active match failed.
          if (!active.matchedCount) return false;
          const removed = await accounts.deleteOne({_id:key,id:userId,expected},opts);
          if (!removed.deletedCount) return false;
          // Both people's drafts for these calls go, because each one quotes both speakers.
          // Look the calls up before their rows are deleted.
          const calls = await reviewedHistory.find({tenantId:"public-videomeet",participantIds:userId},
            {...opts,projection:{roomId:1}}).toArray();
          await recapDrafts.deleteMany({tenantId:"public-videomeet",
            $or:[{accountId:userId},{roomId:{$in:calls.map(call=>call.roomId)}}]},opts);
          await reviewedHistory.deleteMany({tenantId:"public-videomeet",participantIds:userId},opts);
          await reviewedVectors.deleteMany({tenantId:"public-videomeet",participantIds:userId},opts);
          await sessions.deleteMany({id:userId},opts);
          return true;
        });
      } }),
      revoke: (key) => sessions.deleteOne({ _id: key }),
      close: () => client.close(),
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}
