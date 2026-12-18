import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {MongoClient} from "mongodb";
import {validatePreviewAtlasUri} from "../meeting-ai/private-staging-atlas.js";
import {once} from "node:events";
import {privateSyntheticConfig} from "./private-synthetic-launch.mjs";
import {createPrivateSyntheticHttpWithSessions} from "./private-synthetic-sessions.mjs";

async function listen(server,port){
  server.listen(port,"0.0.0.0");
  await once(server,"listening");
}

// Explicit entry; importing this module never starts or allocates anything.
// The provider terminates TLS; only its exact original HTTPS app origin is
// accepted. Health is a separate empty status for the ingress probe.
export async function startPrivateSyntheticReview(env,{now=Date.now,bind=listen,mongoClient}={}){
  const config=privateSyntheticConfig(env,now());
  if(!config)throw Error("Private synthetic review is disabled");
  const raw=env.PORT??"10000", port=Number(raw);
  if(typeof raw!=="string"||!/^[1-9]\d{0,4}$/.test(raw)||port>65535)throw Error("Invalid private service port");
  const owned=!mongoClient;
  const client=mongoClient??new MongoClient(validatePreviewAtlasUri(env.VIDEOMEET_PRIVATE_SYNTHETIC_MONGO_URI),
    {serverSelectionTimeoutMS:3500,maxPoolSize:2});
  let runtime,closing;
  const close=()=>closing??=Promise.resolve().then(async()=>{
    try{await runtime?.close();}finally{if(owned)await client.close();}
  });
  try{
    runtime=await createPrivateSyntheticHttpWithSessions({env,now,requireHttpsIngress:true,mongoClient:client});
    if(now()>=config.expiresAt)throw Error("Private synthetic review expired before bind");
    await bind(runtime.server,port);
    if(now()>=config.expiresAt)throw Error("Private synthetic review expired during bind");
    runtime.server.once("close",()=>{void close().catch(()=>{process.exitCode=1;});});
    return {...runtime,close};
  }catch(error){await close();throw error;}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  try{
    const runtime=await startPrivateSyntheticReview(process.env);
    const close=()=>void runtime.close().catch(()=>{process.exitCode=1;});
    for(const signal of ["SIGINT","SIGTERM"])process.once(signal,close);
    runtime.server.once("close",()=>{
      for(const signal of ["SIGINT","SIGTERM"])process.removeListener(signal,close);
    });
    console.log("Isolated synthetic VideoMeet review is listening.");
  }catch{
    console.error("Private synthetic VideoMeet review not started.");
    process.exitCode=1;
  }
}
