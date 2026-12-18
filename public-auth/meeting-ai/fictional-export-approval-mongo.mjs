import {createFictionalExportApprovals} from "../../meeting-note/persistent-export-approval.mjs";
import {STAGING_LEDGER_DB} from "./fictional-consent-mongo.mjs";

// Stores only owner, exact scope, digest, expiry and explicit approval state.
export async function openMongoFictionalExportApprovals(client,{database,now=Date.now,readCurrentRecap}={}) {
  if (database!==STAGING_LEDGER_DB || typeof readCurrentRecap!=="function") {
    throw new Error("Invalid isolated fictional approval configuration");
  }
  const approvals=client.db(database).collection("fictional_export_approvals_v1");
  const read={readPreference:"primary",readConcern:{level:"majority"}};
  const write={writeConcern:{w:"majority"}};
  await approvals.createIndex({purgeAt:1},{name:"export_expiry",expireAfterSeconds:0});
  const live=(owner,proposal,time)=>({_id:proposal,owner,expires:{$gt:time}});
  const change=(owner,proposal,time,state)=>approvals.updateOne({
    ...live(owner,proposal,time),state:{$in:["approved","opted_in"]},
  },{$set:{state}},write);
  return createFictionalExportApprovals({
    get:(owner,proposal,time)=>approvals.findOne(live(owner,proposal,time),read),
    async insert(row){
      try {
        await approvals.insertOne({_id:row.proposal,...row,state:"approved",purgeAt:new Date(row.expires)},write);
      } catch(error) {
        if (error?.code!==11000) throw error;
      }
    },
    optIn:async(...args)=>(await change(...args,"opted_in")).matchedCount===1,
    revoke:async(...args)=>(await change(...args,"revoked")).modifiedCount===1,
    purge:async time=>(await approvals.deleteMany({expires:{$lte:time}},write)).deletedCount,
    close:()=>{}, // The caller owns the shared MongoClient.
  },{now,readCurrentRecap});
}
