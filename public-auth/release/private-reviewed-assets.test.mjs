import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtemp,writeFile,symlink,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {openPrivateReviewedAssets} from "./private-reviewed-assets.mjs";

async function fixture(t){
  const directory=await mkdtemp(join(tmpdir(),"vm-assets-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const sha=value=>createHash("sha256").update(value).digest("hex");
  const changes=[
    ["index.html","/__private-react-review/index.html","text/html","<main>Fictional</main>"],
    ["worker.wasm","/__caption-review/vosk-loader.wasm","application/wasm","Test double only"],
    ["notices.txt","/__private-review/notices/THIRD-PARTY-NOTICES.txt","text/plain","Fictional notices"] ];
  const files=[];
  for(const [file,route,type,text] of changes){
    await writeFile(join(directory,file),text);
    files.push({file,route,type,bytes:Buffer.byteLength(text),sha256:sha(text)});
  }
  async function inputs(selection=files){
    const manifestPath=join(directory,"manifest.json");
    const text=JSON.stringify({scope:"private-reviewed-caption-stage",files:selection});
    await writeFile(manifestPath,text);
    return {directory,manifestPath,manifestSha256:sha(text)};
  }
  return {directory,inputs,files};
}

test("exact manifest admits only listed static assets",async t=>{
  const {inputs}=await fixture(t),set=await openPrivateReviewedAssets(await inputs());
  assert.equal(set.count,3);
  assert.equal(set.lookup("/__caption-review/vosk-loader.wasm").type,"application/wasm");
  assert.equal(set.lookup("/auth/session"),null);
  assert.equal(set.lookup("/__private-react-review/assets/unknown.js"),null);
});
test("modified manifest or reviewed file fails closed",async t=>{
  const {inputs,directory}=await fixture(t),config=await inputs();
  await assert.rejects(openPrivateReviewedAssets({...config,manifestSha256:"0".repeat(64)}),/manifest identity/);
  await writeFile(join(directory,"worker.wasm"),"Test Double only");
  await assert.rejects(openPrivateReviewedAssets(config),/asset identity/);
});
test("invalid routes, duplicate entries, missing notices and symlink deny activation",async t=>{
  const {inputs,files,directory}=await fixture(t);
  await assert.rejects(openPrivateReviewedAssets(await inputs([...files,...files])),/asset entry/);
  await assert.rejects(openPrivateReviewedAssets(await inputs(files.slice(0,2))),/Incomplete/);
  await assert.rejects(openPrivateReviewedAssets(await inputs([{...files[0],route:"/auth/session"},...files.slice(1)])),/asset entry/);
  await symlink("worker.wasm",join(directory,"wrapper.wasm"));
  await assert.rejects(openPrivateReviewedAssets(await inputs([files[0],{...files[1],file:"wrapper.wasm"},files[2]])),/asset path/);
});
