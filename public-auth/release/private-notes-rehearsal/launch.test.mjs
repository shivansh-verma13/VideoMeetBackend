import test from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {selectPrivateSenderEnv} from "./launch.mjs";

test("only named provider and Notes inputs are read; unknown or legacy values never reach the child",()=>{
  const read=[];
  const source=new Proxy({
    PORT:"10000", RENDER:"true", NOTES_REVIEW_SENDER_ENABLED:"true",
    VIDEOMEET_AI_ATLAS_READONLY_URI:"inert-test-fixture", NOTES_REVIEW_UNKNOWN:"do-not-forward",
    NODE_OPTIONS:"inert-test-fixture",
  },{
    ownKeys(){throw Error("Parent environment was enumerated");},
    get(target,key){read.push(key);return target[key];},
  });
  const env=selectPrivateSenderEnv(source);
  assert.deepEqual({...env},{PORT:"10000",RENDER:"true",NOTES_REVIEW_SENDER_ENABLED:"true"});
  assert.deepEqual(read,["RENDER","PORT","NOTES_REVIEW_SENDER_ENABLED"]);
});

test("standalone wrapper fails safely when disabled",async()=>{
  const child=spawn(process.execPath,[fileURLToPath(new URL("./launch.mjs",import.meta.url))],{
    env:{VIDEOMEET_AI_ATLAS_READONLY_URI:"inert-test-fixture"},stdio:["ignore","ignore","pipe"],
  });
  let output="";
  child.stderr.on("data",x=>{output+=x;});
  const [code]=await once(child,"close");
  assert.equal(code,1);
  assert.equal(output,"Private fictional Notes sender was not started.\n");
});
