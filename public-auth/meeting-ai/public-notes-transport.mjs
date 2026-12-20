import {createHmac,timingSafeEqual} from "node:crypto";
const hex=/^[a-f0-9]{64}$/;
export const validKey=key=>typeof key==="string"&&hex.test(key);
export const preparePath="/internal/public-meeting-export/prepare";
export const readPath="/internal/public-meeting-export/read";
export const videoOrigin="https://videomeet-portfolio-accounts.onrender.com";
export const notesApiOrigin="https://notepadapp.onrender.com";
export const notesOrigin="https://nottepaddapp.netlify.app";
const sign=(key, time, path, body)=>createHmac("sha256",key).update(JSON.stringify([time,path,body])).digest("hex");

export async function signedPost(origin,path,key,payload,fetcher=fetch,now=Date.now){
  const body=JSON.stringify(payload),time=String(now());
  const response=await fetcher(origin+path,{method:"POST",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(5000),
    headers:{"content-type":"application/json","x-meeting-export-time":time,"x-meeting-export-signature":sign(key,time,path,body)},body});
  if(!response.ok||!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")??""))return null;
  const parts=[];
  let size=0;
  for await(const part of response.body){
    size+=part.length;
    if(size>32768)return null;
    parts.push(part);
  }
  return JSON.parse(Buffer.concat(parts).toString("utf8"));
}
export function verifySigned(req,key,path,now=Date.now){
  const time=req.get("x-meeting-export-time"),provided=req.get("x-meeting-export-signature");
  if(req.get("origin")||req.get("cookie")||req.originalUrl!==path||!/^\d{13}$/.test(time??"")||Math.abs(now()-Number(time))>10000||!hex.test(provided??"")||!Buffer.isBuffer(req.body))return null;
  const body=req.body.toString("utf8");
  if(!timingSafeEqual(Buffer.from(provided,"hex"),Buffer.from(sign(key,time,path,body),"hex")))return null;
  try{return JSON.parse(body);}catch{return null;}
}
const id=/^[a-f0-9-]{36}$/;
export function proposalScope(proposalId){
  if(typeof proposalId!=="string")return null;
  const parts=proposalId.split("_");
  const [roomId,epoch,revisionString]=parts,revision=Number(revisionString);
  if(parts.length!==3||!id.test(roomId)||!id.test(epoch)||!Number.isSafeInteger(revision)||revision<1||revision>80||String(revision)!==revisionString)return null;
  return {roomId,epoch,revision};
}
export const proposalFor=({roomId,epoch,revision})=>[roomId,epoch,revision].join("_");
