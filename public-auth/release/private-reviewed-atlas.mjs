import {MongoClient} from "mongodb";

const stageOrigin="https://videomeet-ai-staging.onrender.com";
const stageHost=new URL(stageOrigin).hostname;
const stageService="srv-dch86dmc6qcc73bsbqd0";
export const reviewedAtlasDatabase="videomeet_ai_staging";
export const reviewedAtlasCollection="fictional_reviewed_speech_v1";
export const reviewedNonceCollection="fictional_reviewed_notes_nonce_v1";
const expiryIndex="reviewed_speech_expiry_v1";

export async function openPrivateReviewedAtlas({env,approvedAtlas,endsAt,now=Date.now,Client=MongoClient}={}){
  if(env?.VIDEOMEET_PRIVATE_REVIEWED_ATLAS!=="1")return null;
  const target=approvedAtlas;
  const fail=()=>Error("Exact private reviewed storage is not ready");
  const start=now(),notesEnabled=env.NOTES_REVIEW_SENDER_ENABLED==="true";
  if(env.RENDER!=="true"||env.RENDER_SERVICE_ID!==stageService||env.RENDER_EXTERNAL_URL!==stageOrigin||
      env.RENDER_EXTERNAL_HOSTNAME!==stageHost||Object.keys(env).some(k=>env[k]&&/^VIDEOMEET_(PUBLIC|NETLIFY|BETA|AUTH|INVITE)_/.test(k))||
      !Number.isSafeInteger(start)||!Number.isSafeInteger(endsAt)||endsAt<=start||endsAt>start+15*60_000||
      target?.serviceId!==stageService||target.database!==reviewedAtlasDatabase||target.collection!==reviewedAtlasCollection||
      !Number.isSafeInteger(target.verifiedAt)||target.verifiedAt>start||target.verifiedAt<start-900000||
      !Number.isSafeInteger(target.expiresAt)||target.expiresAt<endsAt||
      target.exactCollectionOnly!==true||target.temporaryFictionalDataOnly!==true||
      (notesEnabled ? target.nonceCollection!==reviewedNonceCollection : target.nonceCollection!==undefined)||
      !/^[a-z0-9][a-z0-9.-]+\.mongodb\.net$/.test(target.clusterHostname??""))
    throw fail();
  let parsed;
  try{parsed=new URL(env.VIDEOMEET_PRIVATE_REVIEWED_ATLAS_URI);}catch{throw fail();}
  if(parsed.protocol!=="mongodb+srv:"||parsed.hostname!==target.clusterHostname||parsed.port||
      !parsed.username||!parsed.password||parsed.pathname!=="/"+reviewedAtlasDatabase||parsed.hash||
      [...parsed.searchParams].some(([key,value])=>key!=="authSource"||value!=="admin")||
      parsed.searchParams.getAll("authSource").length>1)throw fail();
  const client=new Client(parsed.href,{serverSelectionTimeoutMS:3200,connectTimeoutMS:3000,maxPoolSize:3,
    readPreference:"primary",writeConcern:{w:"majority"}});
  try{
    const db=client.db(reviewedAtlasDatabase);
    const collection=db.collection(reviewedAtlasCollection);
    const nonces=notesEnabled ? db.collection(reviewedNonceCollection) : null;
    for(const table of [collection,...(nonces?[nonces]:[])]){
      const found=await table.listIndexes({maxTimeMS:2000}).toArray();
      if(!found.some(index=>index.name===expiryIndex&&index.expireAfterSeconds===0&&
        Object.keys(index.key??{}).length===1&&index.key.purgeAt===1)||now()>=endsAt)throw fail();
    }
    const open=()=>now()>=start&&now()<endsAt;
    const reads={readPreference:"primary",readConcern:{level:"majority"},maxTimeMS:2000};
    const writes={writeConcern:{w:"majority",wtimeoutMS:2000}};
    const live=filter=>({...filter,purgeAt:{$gt:new Date(now())}});
    return {collection:{
      findOne(filter,options={}) {
        return open() ? collection.findOne(live(filter),{projection:options.projection,sort:options.sort,...reads}) : null;
      },
      find(filter,options={}) {
        const {limit}=options;
        if(!Number.isSafeInteger(limit)||limit<1||limit>6)throw fail();
        return {async toArray(){
          if(!open())return [];
          const rows=await collection.find(live(filter),{
            projection:options.projection,sort:options.sort,limit,...reads,
            maxTimeMS:Math.min(reads.maxTimeMS,1500),
          }).toArray();
          return open()?rows.slice(0,limit):[];
        }};
      },
      insertOne(value) {
        if(!open())throw fail();
        return collection.insertOne({...value,purgeAt:new Date(endsAt)},writes);
      },
      replaceOne(filter,value) {
        if(!open())return {modifiedCount:0};
        const deadline={$lt:[{$toLong:"$$NOW"},endsAt]};
        return collection.replaceOne({...live(filter),$expr:filter.$expr?{$and:[deadline,filter.$expr]}:deadline},
          {...value,purgeAt:new Date(endsAt)},writes);
      },
    },notesState:nonces&&{
      // The exact collection has a TTL index. No destructive delete is needed.
      purge:async()=>{},
      async consume({purpose,nonce,expiresAt,now:observed}={}){
        const time=now();
        if(!open()||purpose!=="read"||typeof nonce!=="string"||
            !/^[a-f0-9-]{36}$/.test(nonce)||!Number.isSafeInteger(expiresAt)||
            !Number.isSafeInteger(observed)||observed>time||time-observed>4000||
            expiresAt<=time||expiresAt>time+8000)return false;
        try {
          await nonces.insertOne({_id:purpose+":"+nonce,purgeAt:new Date(Math.min(endsAt,expiresAt))},writes);
          return open()&&now()<expiresAt;
        } catch(error){if(error?.code===11000)return false;throw fail();}
      },
    },close:()=>client.close()};
  }catch(error){
    try{await client.close();}catch{}
    // Driver/provider errors may contain details we should not expose to logs.
    throw fail();
  }
}
