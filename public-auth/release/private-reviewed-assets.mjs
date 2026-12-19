// Source-only staging asset intake. This is deliberately separate from npm ci,
// any fetcher, a public static root, or release asset publishing.
import {createHash} from "node:crypto";
import {createReadStream} from "node:fs";
import {lstat,open,realpath,stat} from "node:fs/promises";
import {isAbsolute,resolve,sep} from "node:path";

const digestOK=value=>typeof value==="string"&&/^[0-9a-f]{64}$/.test(value);
const cleanFile=value=>typeof value==="string" && value.length<=180 &&
  value.split("/").every(part=>/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part));
const prefixes=["/__private-react-review/assets/","/__caption-review/","/caption-model-files/vosk-en-0.15/","/__private-review/notices/"];
const routeOK=value=>value==="/__private-react-review/index.html" ||
  (typeof value==="string" && prefixes.some(prefix=>value.startsWith(prefix)&&cleanFile(value.slice(prefix.length))));
const types=new Set(["text/html","text/javascript","text/css","text/plain","application/json",
  "application/wasm","application/octet-stream","font/ttf","image/webp","image/png","image/x-icon"]);
const capBytes=85*1024*1024;

async function bytesOf(path,max) {
  const handle=await open(path,"r");
  try {
    const info=await handle.stat();
    if (!info.isFile() || info.size<1 || info.size>max)throw Error("Invalid asset manifest");
    return await handle.readFile();
  } finally {await handle.close();}
}

export async function openPrivateReviewedAssets({directory,manifestPath,manifestSha256}={}) {
  if (typeof directory!=="string" || !isAbsolute(directory) ||
      typeof manifestPath!=="string" || !isAbsolute(manifestPath) || !digestOK(manifestSha256))
    throw Error("Missing isolated reviewed asset pins");
  const root=await realpath(directory);
  const rawManifest=await bytesOf(manifestPath,64*1024);
  if (createHash("sha256").update(rawManifest).digest("hex")!==manifestSha256)throw Error("Wrong asset manifest identity");
  const manifest=JSON.parse(rawManifest.toString("utf8"));
  if (manifest?.scope!=="private-reviewed-caption-stage" || !Array.isArray(manifest.files) ||
      !manifest.files.length || manifest.files.length>100)throw Error("Invalid asset manifest");
  let total=0;
  const files=new Map();
  for(const item of manifest.files){
    if(!routeOK(item?.route) || files.has(item.route) || !cleanFile(item.file) || !types.has(item.type) ||
        !Number.isSafeInteger(item.bytes) || item.bytes<1 || item.bytes>64*1024*1024 || !digestOK(item.sha256))
      throw Error("Invalid reviewed asset entry");
    total+=item.bytes;
    if(total>capBytes)throw Error("Reviewed assets exceed budget");
    const full=resolve(root,item.file);
    if(!full.startsWith(root+sep) || await realpath(full)!==full ||
        !(await lstat(full)).isFile() || (await stat(full)).size!==item.bytes)throw Error("Reviewed asset path not admitted");
    const hash=createHash("sha256");
    for await (const chunk of createReadStream(full)) hash.update(chunk);
    if(hash.digest("hex")!==item.sha256)throw Error("Reviewed asset identity mismatch");
    files.set(item.route,Object.freeze({full,bytes:item.bytes,type:item.type,sha256:item.sha256}));
  }
  if(!files.has("/__private-react-review/index.html") || !files.has("/__caption-review/vosk-loader.wasm") ||
      !files.has("/__private-review/notices/THIRD-PARTY-NOTICES.txt"))
    throw Error("Incomplete reviewed asset set");
  // Future mount must admit the fixture session, strict origin and deadline.
  // Caller must keep this deployment directory immutable after validation.
  return Object.freeze({fingerprint:manifestSha256, count:files.size, size:total, lookup:key=>files.get(key)??null,entries:()=>files.entries()});
}
