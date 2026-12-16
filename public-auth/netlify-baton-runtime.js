import {CALL_BROWSER_ORIGIN} from "./netlify-call-tickets.js";
import {configurePublicCallPilot} from "./public-call-pilot.js";

export async function configureNetlifyBatonPilot({env, config, authStore, now=Date.now}) {
  if (env.VIDEOMEET_PUBLIC_CALL_PILOT !== "true") return null;
  if (!config.auth?.secure || config.auth.mongoMode!=="public" ||
      config.netlifyProxy?.origin!==CALL_BROWSER_ORIGIN ||
      typeof authStore?.openPublicSocketTicketStore!=="function" ||
      typeof authStore?.session!=="function") {
    throw Error("Verified canonical public account ingress is required.");
  }
  const pilot=await configurePublicCallPilot({env,config,authStore,now});
  return {...pilot,ticketStore:await authStore.openPublicSocketTicketStore()};
}
