export const PRIVATE_AI_ORIGIN="https://videomeet-ai-staging.onrender.com";
const permits=new WeakSet();
export function createHostedAiPermit(check){
 if(typeof check!=="function")throw new TypeError("Private AI readiness check required");
 const token=Object.freeze({readiness(){
  try {const value=check();return ["ready","atlas_not_configured","atlas_unavailable"].includes(value)?value:"atlas_unavailable";}
  catch{return "atlas_unavailable";}
 }});
 permits.add(token);
 return token;
}
export function isHostedAiPermit(token){return permits.has(token);}
