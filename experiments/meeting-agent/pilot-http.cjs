// Isolated HTTP entrypoint for VideoMeet meeting intelligence. No server starts on import.
const {randomUUID}=require('node:crypto');
const {searchLocal,followUp}=require('./retrieval.cjs');
const LIMIT=4096;
const ID=/^[a-zA-Z0-9_-]{1,80}$/;
const response=(res,status,data)=>{
 res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});
 res.end(JSON.stringify(data));
};
const fail=(status)=>Object.assign(new Error(),{status});
async function readJson(req) {
 let size=0;
 const chunks=[];
 // Keep the socket usable long enough to return 413, without buffering the excess.
 const stream=req.iterator({destroyOnReturn:false});
 for await(const chunk of stream) {
   size+=chunk.length;
   if(size>LIMIT){req.resume();throw fail(413);}
   chunks.push(chunk);
 }
 try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw fail(400);}
}
// The hosting app owns authentication and must supply a current consent+record snapshot.
// Scopes are validated against server records, not chat claims. No client-provided transcript.
function createPilotHandler({authenticate,loadMeeting}){
 if(typeof authenticate!=='function'||typeof loadMeeting!=='function')throw new TypeError('trusted adapters required');
 return async(req,res)=>{
  try{
   if(req.url!=='/pilot/meeting-intelligence') return response(res,404,{error:'not_found'});
   if(req.method!=='POST'){res.setHeader('allow','POST');return response(res,405,{error:'method_not_allowed'});}
   const type=(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
   if(type!=='application/json')return response(res,415,{error:'json_required'});
   const actor=await authenticate(req);
   if(!actor||typeof actor.ownerId!=='string'||!actor.ownerId)return response(res,401,{error:'sign_in_required'});
   const b=await readJson(req);
   if(!b||typeof b!=='object'||Array.isArray(b)||Object.keys(b).some(k=>!['meetingId','mode','query','optIn'].includes(k))||
     typeof b.meetingId!=='string'||!ID.test(b.meetingId)||!['search','draft'].includes(b.mode)||typeof b.query!=='string'||!b.query.trim()||b.query.length>250||
     b.optIn!==true)return response(res,400,{error:'invalid_or_missing_opt_in'});
   const m=await loadMeeting({ownerId:actor.ownerId,meetingId:b.meetingId});
   if(!m||m.ownerId!==actor.ownerId||m.meetingId!==b.meetingId||!Number.isSafeInteger(m.revision)||m.revision<1||
      m.consent?.status!=='granted'||m.consent?.dataset!=='fictional'||
      !Array.isArray(m.consent?.purposes)||!m.consent.purposes.includes(b.mode))
      return response(res,404,{error:'meeting_unavailable'});
   if(!Array.isArray(m.segments)||m.segments.length>400)return response(res,503,{error:'record_unavailable'});
   const ids=new Set();
   const segments=m.segments.map(s=>{
     if(!s||typeof s.segmentId!=='string'||!ID.test(s.segmentId)||ids.has(s.segmentId)||typeof s.text!=='string'||s.text.length>4000)throw fail(503);
     ids.add(s.segmentId);
     return {meetingId:m.meetingId,segmentId:s.segmentId,text:s.text};
   });
   if(b.mode==='search'){
    return response(res,200,{meetingId:m.meetingId,revision:m.revision,results:searchLocal(b.query,segments).slice(0,5)});
   }
   const knownTasks=(Array.isArray(m.knownTasks)?m.knownTasks:[]).filter(t=>typeof t==='string').slice(0,100);
   const d=followUp({query:b.query,segments,knownTasks,proposalId:randomUUID()});
   return response(res,200,{meetingId:m.meetingId,revision:m.revision,...d,canSave:false});
  }catch(e){
   if(res.headersSent)return;
   const status=[400,413,503].includes(e?.status)?e.status:503;
   response(res,status,{error:{400:'invalid_json',413:'request_too_large',503:'record_unavailable'}[status]});
  }
 };
}
module.exports={createPilotHandler};
