export const PRIVATE_AI_ORIGIN="https://videomeet-ai-staging.onrender.com";
const permits=new WeakSet();
export function createHostedAiPermit(check,{evidenceMode="atlas-fixture"}={}){
 if(typeof check!=="function" || !["atlas-fixture","lexical-fixture"].includes(evidenceMode))throw new TypeError("Private AI readiness check required");
 const token=Object.freeze({evidenceMode,readiness(){
  try {const value=check();return ["ready","atlas_not_configured","atlas_unavailable"].includes(value)?value:"atlas_unavailable";}
  catch{return "atlas_unavailable";}
 }});
 permits.add(token);
 return token;
}
export function isHostedAiPermit(token){return permits.has(token);}
