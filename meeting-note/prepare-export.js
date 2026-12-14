export const PREPARE_EXPORT_PATH='/auth/meeting-note-export/prepare';
const statuses={VIDEOMEET_SIGN_IN_REQUIRED:401,EXPORT_UNAVAILABLE:404};
function checkedOrigin(s){
  const u=new URL(s);
  if(u.protocol!=='https:' || u.origin!==s)throw new Error('INVALID_ORIGIN');
  return u;
}
export function createPrepareMeetingExportHandler({videoOrigin,notesOrigin,startExport}){
  checkedOrigin(videoOrigin);
  const expected=new URL('/export/meeting',checkedOrigin(notesOrigin)).href;
  return async (req,res)=>{
    const send=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(data));};
    if(req.url!==PREPARE_EXPORT_PATH||req.method!=='POST')return send(404,{error:'NOT_FOUND'});
    if(req.headers.origin!==videoOrigin||req.headers['x-videomeet-request']!=='1')return send(403,{error:'FORBIDDEN'});
    if((req.headers['content-type']??'').split(';')[0]!=='application/json')return send(415,{error:'JSON_REQUIRED'});
    try{
      const chunks=[];let length=0;
      for await(const chunk of req){length+=chunk.length;if(length>2048)return send(413,{error:'PAYLOAD_TOO_LARGE'});chunks.push(chunk);}
      let body;
      try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return send(400,{error:'INVALID_REQUEST'});}
      if(!body||Object.keys(body).length!==1||typeof body.proposalId!=='string'||!/^[A-Za-z0-9_-]{8,100}$/.test(body.proposalId))return send(400,{error:'INVALID_REQUEST'});
      const prepared=await startExport(req,body.proposalId);
      if(!prepared||!/^[A-Za-z0-9_-]{43}$/.test(prepared.proof??'')||prepared.consentUrl!==expected||!Number.isSafeInteger(prepared.expiresAt))return send(500,{error:'EXPORT_UNAVAILABLE'});
      return send(200,{proof:prepared.proof,consentUrl:expected,expiresAt:prepared.expiresAt});
    }catch(error){
      const status=Object.hasOwn(statuses,error?.message)?statuses[error.message]:500;
      return send(status,{error:status===500?'EXPORT_UNAVAILABLE':error.message});
    }
  };
}
