// Only the private, already-authorized model route can use these sidecars.
// The compressed files never become routes. Compression does not relax auth.
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,realpath} from "node:fs/promises";
import {resolve,sep} from "node:path";
import {createGunzip} from "node:zlib";
import {pipeline} from "node:stream/promises";

const prefix="/caption-model-files/vosk-en-0.15/";
const clean=p=>typeof p==="string" && p.split("/").every(x=>/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(x));

export async function openPrivateCaptionTransfer({sidecarRoot,entries}){
  const abs=resolve(sidecarRoot);
  if(await realpath(abs)!==abs || !(await lstat(abs)).isDirectory())throw Error("Private model wire root is not admitted");
  const table=new Map();
  for (const [route,{bytes,sha256}] of entries){
    if (!route.startsWith(prefix)) continue;
    const name=route.slice(prefix.length);
    if(!clean(name))throw Error("Unexpected model wire path");
    const full=resolve(abs,name+".gz");
    let stats;
    try{stats=await lstat(full);}catch(e){if(e.code==="ENOENT")continue;throw e;}
    if(!full.startsWith(abs+sep)||await realpath(full)!==full||!stats.isFile()||stats.size<1||stats.size>=bytes)
      throw Error("Private model wire sidecar is not admitted");
    const hash=createHash("sha256");
    let length=0;
    await pipeline(createReadStream(full),createGunzip(),async source=>{
      for await(const chunk of source){
        length+=chunk.length;
        if(length>bytes)throw Error("Private model wire size mismatch");
        hash.update(chunk);
      }
    });
    if(length!==bytes||hash.digest("hex")!==sha256)throw Error("Private model wire identity mismatch");
    table.set(route,full);
  }
  return Object.freeze({lookup:route=>table.get(route)??null});
}

export function sendPrivateCaptionAsset(req,res,selected,wire){
  const gzip=wire?.lookup(req.path);
  if(gzip){
    res.vary("Accept-Encoding");
    // Do not send gzip if the browser explicitly refuses it or requests identity.
    if(req.acceptsEncodings("gzip","identity")==="gzip"){
      res.set({"Content-Type":selected.type,"Content-Encoding":"gzip","Accept-Ranges":"none"});
      return res.sendFile(gzip,{cacheControl:false,etag:false,lastModified:false,acceptRanges:false});
    }
  }
  return res.set("Content-Type",selected.type).sendFile(selected.full,{cacheControl:false,etag:false,lastModified:false});
}
