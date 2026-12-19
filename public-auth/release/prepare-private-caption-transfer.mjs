import {mkdir,stat,unlink} from "node:fs/promises";
import {createReadStream,createWriteStream} from "node:fs";
import {dirname,resolve,sep} from "node:path";
import {createGzip} from "node:zlib";
import {pipeline} from "node:stream/promises";
import {openPrivateReviewedAssets} from "./private-reviewed-assets.mjs";
import {openPrivateCaptionTransfer} from "./private-caption-transfer.mjs";

const [directory,manifestPath,manifestSha256]=process.argv.slice(2);
if(!directory||!manifestPath||!manifestSha256)throw Error("Missing exact private package");
const root=resolve(directory);
const sidecars=resolve(dirname(root),"model-wire");
const assets=await openPrivateReviewedAssets({directory:root,manifestPath:resolve(manifestPath),manifestSha256});
await mkdir(sidecars,{mode:0o700});
let raw=0,wire=0,compressed=0;
const prefix="/caption-model-files/vosk-en-0.15/";
for(const [route,item] of assets.entries()){
  if(!route.startsWith(prefix))continue;
  raw+=item.bytes;
  const out=resolve(sidecars,route.slice(prefix.length)+".gz");
  if(!out.startsWith(sidecars+sep))throw Error("Invalid sidecar destination");
  await mkdir(dirname(out),{recursive:true,mode:0o700});
  await pipeline(createReadStream(item.full),createGzip({level:6}),createWriteStream(out,{flags:"wx",mode:0o600}));
  const info=await stat(out);
  if(info.size>=item.bytes){await unlink(out);wire+=item.bytes;}
  else{wire+=info.size;compressed++;}
}
await openPrivateCaptionTransfer({sidecarRoot:sidecars,entries:assets.entries()});
console.log(JSON.stringify({compressed,rawModelBytes:raw,gzipModelBytes:wire}));
