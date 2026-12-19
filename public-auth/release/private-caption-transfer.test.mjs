import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,mkdir,rm,symlink,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {gzipSync} from "node:zlib";
import {openPrivateCaptionTransfer,sendPrivateCaptionAsset} from "./private-caption-transfer.mjs";
const raw=Buffer.from("fixed fictional model fixture".repeat(2048));
const route="/caption-model-files/vosk-en-0.15/graph/file";
const outside="/__caption-review/worker.mjs";
const pinned={type:"application/octet-stream",bytes:raw.length,sha256:createHash("sha256").update(raw).digest("hex")};
async function fixture(t){
  const root=await mkdtemp(join(tmpdir(),"vm-wire-")); t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(join(root,"graph"));const compressed=join(root,"graph/file.gz");
  const entries=new Map([[route,pinned],[outside,pinned]]);
  return {root,compressed,entries};
}
test("only decoded-and-verified caption files get admitted; other assets ignored",async t=>{
  const {root,compressed,entries}=await fixture(t);
  await writeFile(compressed,gzipSync(raw));
  const wire=await openPrivateCaptionTransfer({sidecarRoot:root,entries});
  assert.equal(wire.lookup(route),compressed);
  assert.equal(wire.lookup(outside),null);
  assert.equal(wire.lookup(route+".gz"),null);
});
test("corrupt, changed and symbolic-link model sidecars are rejected",async t=>{
  const {root,compressed,entries}=await fixture(t);
  await writeFile(compressed,Buffer.from("no gzip"));
  await assert.rejects(openPrivateCaptionTransfer({sidecarRoot:root,entries}));
  await writeFile(compressed,gzipSync(Buffer.from("incorrect")));
  await assert.rejects(openPrivateCaptionTransfer({sidecarRoot:root,entries}),/identity mismatch|size mismatch/);
  await rm(compressed);
  await writeFile(join(root,"target.gz"),gzipSync(raw));
  await symlink(join(root,"target.gz"),compressed);
  await assert.rejects(openPrivateCaptionTransfer({sidecarRoot:root,entries}),/not admitted/);
});
test("wire selection preserves content type, varies negotiation, and disables compressed ranges",()=>{
  const wire={lookup:x=>x===route?"/fake/file.gz":null};
  for(const preference of ["gzip","identity",false]){
    const calls=[],res={vary(x){calls.push(["vary",x]);},set(x,y){calls.push(["set",x,y]);return this;},sendFile(path,opts){calls.push(["send",path,opts]);}};
    sendPrivateCaptionAsset({path:route,acceptsEncodings:()=>preference},res,{...pinned,full:"/fake/file"},wire);
    assert.deepEqual(calls[0],["vary","Accept-Encoding"]);
    assert.equal(calls.at(-1)[1],preference==="gzip"?"/fake/file.gz":"/fake/file");
    if(preference==="gzip")assert.equal(calls.at(-1)[2].acceptRanges,false);
  }
});
