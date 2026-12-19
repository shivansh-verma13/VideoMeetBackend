import {createHash} from "node:crypto";
import {readFile} from "node:fs/promises";
import {MongoClient} from "mongodb";
import {createAtlasTranscriptCandidates} from "./atlas-transcript-candidates.mjs";

const DB="videomeet_ai_staging", TABLE="transcript_vectors", INDEX="videomeet_transcript_vectors";
const MODEL="minilm_l6_b93c588d2682bc2c3ced0fae8a50f3f48004185a", SIZE=384;
const FIXTURE_A={tenantId:"atlas_fixture_tenant_a",accountId:"atlas_fixture_account_a"};
const FIXTURE_MEETING="atlas_fixture_meeting_a";
export const STAGING_VECTOR_QUESTION="What day did the team move the moon sail launch to?";
const fixtureRows=[["a","sail"],["a","budget"],["b","decoy"]];
// Never attach driver errors (which can include a connection URI or query).
const startupFailures = new WeakMap();
const unavailable = (stage, message) => {
 const error = Error(message);
 startupFailures.set(error, stage);
 return error;
};
export const privateAtlasStartupStage = error => startupFailures.get(error) ?? "unknown";

const text={
 sail:"The fictional observatory deferred the moon sail launch until Thursday.",
 budget:"Mina approved the fictional microscope equipment budget."
};
export const stagingVectorRecord={dataset:"fictional",revision:3,segments:Object.entries(text).map(([segmentId,value])=>
 ({meetingId:"today",segmentId,text:value}))};
// Worst-case 384-coordinate nearest-1/512 rounding changes norm by < .0192.
// This sanity check never relaxes the component-by-component pinned match.
const vector=v=>Array.isArray(v)&&v.length===SIZE&&v.every(Number.isFinite)&&Math.abs(Math.hypot(...v)-1)<=.021;
const exactKeys=(r,k)=>r&&typeof r==="object"&&Object.keys(r).sort().join(",")===k.sort().join(",");
const compact=q=>q.trim().toLowerCase().replace(/[?!.]+$/,"");
const expectedIds=fixtureRows.map(([,s])=>"atlas_fixture_"+s);
function checkRow(row,tenant,segment){
 const p="atlas_fixture_";
 return exactKeys(row,["_id","tenantId","participantIds","meetingId","current","modelVersion","generation","revision","segmentId","embedding"])&&
   row._id===p+segment&&row.tenantId===p+"tenant_"+tenant&&
   JSON.stringify(row.participantIds)===JSON.stringify([p+"account_"+tenant])&&
   row.meetingId===p+"meeting_"+tenant&&row.current===true&&row.modelVersion===MODEL&&
   row.generation===p+"gen_"+tenant&&row.revision===0&&row.segmentId===p+segment&&vector(row.embedding);
}

export function readPinnedManifest(bytes,sha){
 if(!/^[a-f0-9]{64}$/.test(sha??"")||bytes.length>50000||createHash("sha256").update(bytes).digest("hex")!==sha)
   throw Error("Fictional fixture manifest not pinned");
 const m=JSON.parse(bytes.toString("utf8"));
 if(m.dryRun!==true||m.database!==DB||m.collection!==TABLE||m.index!==INDEX||m.model!==MODEL||m.dimensions!==SIZE||
   !/^[a-f0-9]{64}$/.test(m.docsSha256??"")||!vector(m.queryVector)||!Array.isArray(m.documents)||m.documents.length!==3||
   !fixtureRows.every(([t,s],i)=>checkRow(m.documents[i],t,s)))throw Error("Unexpected fictional Atlas fixture manifest");
 return m;
}
export function validatePreviewAtlasUri(raw){
 const uri=new URL(raw);
 if(uri.protocol!=="mongodb+srv:"||!uri.hostname.endsWith(".mongodb.net")||uri.pathname!=="/"+DB||
    !uri.username||!uri.password||uri.hash||[...uri.searchParams].some(([k,v])=>k!=="authSource"||v!=="admin")||
    uri.searchParams.getAll("authSource").length>1)throw Error("Atlas credential must target the isolated staging fixture database");
 return raw;
}

export async function createPinnedFixtureAdapter({collection,manifest}){
 const projection=Object.fromEntries(Object.keys(manifest.documents[0]).map(k=>[k,1]));
 let docs;
 try { docs=await collection.find({_id:{$in:expectedIds}},{projection,maxTimeMS:2500}).limit(3).toArray(); }
 catch (error) {
  const stage = error?.code===18 ? "authentication" : error?.code===13 ? "read_permission" :
    error?.name==="MongoServerSelectionError" ? "server_selection" : "fixture_read";
  throw unavailable(stage,"Atlas fictional fixture could not be read");
 }
 if(docs.length!==3||!manifest.documents.every(w=>{
   const row=docs.find(d=>d._id===w._id);
   return checkRow(row,w.tenantId.at(-1),w.segmentId.slice("atlas_fixture_".length))&&
     row.embedding.every((x,i)=>Math.abs(x-w.embedding[i])<=1e-9);
 }))throw unavailable("fixture_mismatch","Atlas fixture check failed");
 const atlas=createAtlasTranscriptCandidates({
  collection,dimensions:SIZE,modelVersion:MODEL,
  maySearch:async(p,m)=>p.tenantId===FIXTURE_A.tenantId&&p.accountId===FIXTURE_A.accountId&&m===FIXTURE_MEETING,
  cite:async(p,r)=>p.tenantId===FIXTURE_A.tenantId&&p.accountId===FIXTURE_A.accountId&&r.meetingId===FIXTURE_MEETING&&
    r.generation==="atlas_fixture_gen_a"&&r.revision===0&&["atlas_fixture_sail","atlas_fixture_budget"].includes(r.segmentId)
      ?{segmentId:r.segmentId}:null
 });
 let probe;
 try { probe=await atlas(FIXTURE_A,{meetingIds:[FIXTURE_MEETING],vector:manifest.queryVector}); }
 catch { throw unavailable("vector_query","Atlas staged vector check unavailable"); }
 if(probe[0]?.ref.segmentId!=="atlas_fixture_sail")throw unavailable("vector_result","Atlas staged vector check unavailable");
 return {
   isReady:()=>true,
   embedLocal:async question=>{
    if(compact(question)!==compact(STAGING_VECTOR_QUESTION))throw Error("No pinned vector for that question");
    return [...manifest.queryVector];
   },
   async search(_principal,{meetingIds,vector:query,scope,allowedSegmentIds}){
    if(JSON.stringify(meetingIds)!=='["today"]'||scope?.meetingId!=="today"||scope.revision!==stagingVectorRecord.revision||
        !Array.isArray(allowedSegmentIds)||query.length!==SIZE||query.some((x,i)=>x!==manifest.queryVector[i]))return [];
    const results=await atlas(FIXTURE_A,{meetingIds:[FIXTURE_MEETING],vector:query});
    return results.flatMap(hit=>{
     const segmentId=hit.ref.segmentId.slice("atlas_fixture_".length);
     if(!allowedSegmentIds.includes(segmentId))return [];
     return [{score:hit.score,ref:{type:"meetingSegment",meetingId:scope.meetingId,
       generation:scope.generation,revision:scope.revision,segmentId}}];
    });
   }
 };
}

export async function openPinnedFixtureAdapter(env,{read=readFile,Client=MongoClient}={}){
 const raw=env.VIDEOMEET_AI_ATLAS_READONLY_URI;
 if(!raw||!env.VIDEOMEET_AI_ATLAS_FIXTURE_SHA256)return null;
 let uri,manifest,client;
 try { uri=validatePreviewAtlasUri(raw); }
 catch { throw unavailable("uri_configuration","Invalid Atlas fixture connection configuration"); }
 try { manifest=readPinnedManifest(await read(new URL("./private-atlas-fixtures.json",import.meta.url)),
   env.VIDEOMEET_AI_ATLAS_FIXTURE_SHA256); }
 catch { throw unavailable("manifest","Invalid pinned Atlas fixture manifest"); }
 try { client=new Client(uri,{serverSelectionTimeoutMS:3500,connectTimeoutMS:3000,socketTimeoutMS:3500,maxPoolSize:2}); }
 catch { throw unavailable("client_configuration","Invalid Atlas fixture client configuration"); }
 try {
  const adapter=await createPinnedFixtureAdapter({collection:client.db(DB).collection(TABLE),manifest});
  return {...adapter,close:()=>client.close()};
 } catch(e) {try { await client.close(); } catch {} throw e;}
}
