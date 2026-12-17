import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';

export const APPROVAL_LOOKUP = '/internal/notes-export/approval';
const maxBody = 1024, maxResponse = 64000, skew = 30_000;
const id = v => typeof v === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(v);
const keyOK = k => Buffer.isBuffer(k) && k.length === 32;
const signature = (key,time,nonce,body) => createHmac('sha256',key)
  .update('videomeet:notes-approval:v1\nPOST\n'+APPROVAL_LOOKUP+'\n'+time+'\n'+nonce+'\n')
  .update(body).digest('hex');
const parse = bytes => JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
const plain = value => value && typeof value === 'object' && !Array.isArray(value);

async function bounded(readable, limit) {
  if (!readable) return null;
  const reader = readable.getReader();
  const chunks = [];
  let size=0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) return Buffer.concat(chunks,size);
      size += value.byteLength;
      if (size>limit) { await reader.cancel(); return null; }
      chunks.push(Buffer.from(value));
    }
  } finally { reader.releaseLock(); }
}

function approvedSnapshot(value,userId,proposalId) {
  if (!plain(value) || value.userId!==userId || value.proposalId!==proposalId || value.status!=='approved' ||
      typeof value.title!=='string' || !value.title.trim() || value.title.length>120 ||
      typeof value.body!=='string' || !value.body.trim() || value.body.length>16000 ||
      !Array.isArray(value.sources) || !value.sources.length || value.sources.length>50 ||
      !value.sources.every(s=>id(s?.meetingId)&&id(s.segmentId))) return null;
  return { userId,proposalId,status:'approved',title:value.title,body:value.body,
    sources:value.sources.map(({meetingId,segmentId})=>({meetingId,segmentId})) };
}

const response = (status, value={error:'unavailable'}) =>
  Response.json(value,{status,headers:{'Cache-Control':'no-store'}});

// No caller identity comes from the request body. This function accepts signed
// requests only, and the injected reader must prove current owner, approval and
// consent. The nonce store must reserve globally/atomically across replicas.
export function createInternalApprovalLookup({ key, origin, reserveNonce, readApproved, now=Date.now }={}) {
  if (!keyOK(key) || new URL(origin).origin!==origin || !origin.startsWith('https://') ||
      typeof reserveNonce!=='function' || typeof readApproved!=='function') throw TypeError('Approval lookup configuration invalid');
  key=Buffer.from(key);
  return async request=>{
    try {
      if (request.url!==origin+APPROVAL_LOOKUP || request.method!=='POST' ||
          request.headers.get('content-type')!=='application/json') return response(404);
      const time=request.headers.get('x-notes-time'), nonce=request.headers.get('x-notes-nonce'),
        sig=request.headers.get('x-notes-signature');
      if (!/^\d{13}$/.test(time??'') || !/^[a-f0-9]{32}$/.test(nonce??'') || !/^[a-f0-9]{64}$/.test(sig??'') ||
          Math.abs(now()-Number(time))>skew) return response(401);
      const body=await bounded(request.body,maxBody);
      if (!body || Math.abs(now()-Number(time))>skew ||
          !timingSafeEqual(Buffer.from(sig,'hex'),Buffer.from(signature(key,time,nonce,body),'hex'))) return response(401);
      const cmd=parse(body);
      if (!plain(cmd) || Object.keys(cmd).length!==2 || !id(cmd.userId) || !id(cmd.proposalId)) return response(400);
      if (await reserveNonce(nonce, new Date(Number(time)+skew+1))!==true || Math.abs(now()-Number(time))>skew) return response(401);
      const approval=approvedSnapshot(await readApproved(cmd.userId,cmd.proposalId),cmd.userId,cmd.proposalId);
      if (!approval) return response(404);
      if (Buffer.byteLength(JSON.stringify(approval))>maxResponse) return response(503);
      return response(200,approval);
    } catch { return response(503); }
  };
}

// Only a server-side Notes adapter should hold this key. Never forward user
// cookies or follow redirects. Missing/stale approvals and transport errors
// both fail closed; the consent coordinator will not write in either case.
export function createInternalApprovalReader({key,origin,fetcher=fetch,now=Date.now,timeoutMs=3500}={}) {
  if (!keyOK(key) || new URL(origin).origin!==origin || !origin.startsWith('https://') ||
      typeof fetcher!=='function' || !Number.isInteger(timeoutMs) || timeoutMs<100 || timeoutMs>5000)
    throw TypeError('Approval reader configuration invalid');
  key=Buffer.from(key);
  const url=origin+APPROVAL_LOOKUP;
  return async (userId,proposalId)=>{
    if (!id(userId)||!id(proposalId)) return null;
    try {
      const time=String(now()),nonce=randomBytes(16).toString('hex'),body=JSON.stringify({userId,proposalId});
      const result=await fetcher(url,{method:'POST',redirect:'error',credentials:'omit',cache:'no-store',
        signal:AbortSignal.timeout(timeoutMs),headers:{'content-type':'application/json','x-notes-time':time,
          'x-notes-nonce':nonce,'x-notes-signature':signature(key,time,nonce,body)},body});
      if (result.status!==200 || !/^application\/json(?:;|$)/i.test(result.headers.get('content-type')??'')) return null;
      const bytes=await bounded(result.body,maxResponse);
      return bytes?approvedSnapshot(parse(bytes),userId,proposalId):null;
    } catch { return null; }
  };
}

export function createMongoApprovalNonceStore(collection){
  return {
    ensureIndex:()=>collection.createIndex({expiresAt:1},{name:'notes_approval_nonce_expiry',expireAfterSeconds:0}),
    async reserveNonce(nonce,expiresAt){
      try { await collection.insertOne({_id:nonce,expiresAt}); return true; }
      catch(error) { if(error?.code===11000)return false; throw error; }
    },
  };
}
