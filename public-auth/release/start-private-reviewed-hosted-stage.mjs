// Explicit private opt-in path only, intended to be called from the existing
// start-private-ai-review command. Importing does not start anything.
import {once} from "node:events";
import {dirname,isAbsolute,resolve} from "node:path";
import {openPrivateReviewedAtlas} from "./private-reviewed-atlas.mjs";
import {openPrivateReviewedHostedStage} from "./open-private-reviewed-hosted-stage.mjs";
import {createPrivateReviewedRenderIngress} from "./private-render-reviewed-ingress.mjs";

export function readPrivateReviewedRelease(env={},now=Date.now) {
  if (env.VIDEOMEET_PRIVATE_REVIEWED_WEB!=="1")return null;
  if (env.VIDEOMEET_REVIEWED_INGRESS_DIAGNOSTIC==="1")throw Error("Private reviewed diagnostic and feature modes conflict");
  const port=env.PORT??"10000";
  if (typeof port!=="string"||!/^[1-9][0-9]{0,4}$/.test(port)||Number(port)>65535)
    throw Error("Invalid private stage port");
  function record(key) {
    const raw=env[key];
    if(typeof raw!=="string"||raw.length<2||raw.length>8192)throw Error("Private review lacks authorized release record");
    try {
      const value=JSON.parse(raw);
      if(!value||typeof value!=="object"||Array.isArray(value))throw Error();
      return value;
    }catch{throw Error("Private review lacks authorized release record");}
  }
  const evidence=record("VIDEOMEET_PRIVATE_REVIEWED_EDGE_RECEIPT");
  const assetConfig={directory:env.VIDEOMEET_PRIVATE_REVIEWED_ASSET_ROOT,manifestPath:env.VIDEOMEET_PRIVATE_REVIEWED_ASSET_MANIFEST,
    manifestSha256:env.VIDEOMEET_PRIVATE_REVIEWED_ASSET_SHA256};
  if(env.VIDEOMEET_PRIVATE_REVIEWED_GZIP_MODELS==="1"){
    if(!assetConfig.directory||!isAbsolute(assetConfig.directory))throw Error("Missing isolated model sidecars");
    assetConfig.modelWire=resolve(dirname(assetConfig.directory),"model-wire");
  }
  const ingress=createPrivateReviewedRenderIngress({env,evidence,expectedAssetManifestSha256:assetConfig.manifestSha256,now});
  if(!ingress?.active())throw Error("Private review ingress evidence missing");
  return {port:Number(port),evidence,assetConfig,approvedAtlas:record("VIDEOMEET_PRIVATE_REVIEWED_ATLAS_RECEIPT"),
    approvedFreeUsage:record("VIDEOMEET_PRIVATE_REVIEWED_RELAY_RECEIPT"),endsAt:ingress.endsAt,
    receiverApproval:env.NOTES_REVIEW_SENDER_ENABLED==="true" ? record("VIDEOMEET_PRIVATE_REVIEWED_NOTES_RECEIPT") : null};
}

export async function startPrivateReviewedHostedStage(env,{now=Date.now}={}) {
  const config=readPrivateReviewedRelease(env,now);
  if(!config)return null;
  const storage=await openPrivateReviewedAtlas({env,approvedAtlas:config.approvedAtlas,endsAt:config.endsAt,now});
  if(!storage)throw Error("Private reviewed storage not enabled");
  let app,closing;
  const close=()=>closing??=Promise.resolve().then(async()=>{
    try{await app?.close();}finally{await storage.close();}
  });
  try{
    app=await openPrivateReviewedHostedStage({env,evidence:config.evidence,assetConfig:config.assetConfig,
      collection:storage.collection,approvedFreeUsage:config.approvedFreeUsage,now,
      ...(config.receiverApproval&&{notes:{state:storage.notesState,receiverApproval:config.receiverApproval}})});
    if(!app||now()>=config.endsAt)throw Error("Private reviewed rehearsal expired before startup");
    app.server.listen(config.port,"0.0.0.0");await once(app.server,"listening");
    if(now()>=config.endsAt)throw Error("Private reviewed rehearsal expired while starting");
    return {server:app.server,close};
  }catch(error){await close();throw error;}
}
