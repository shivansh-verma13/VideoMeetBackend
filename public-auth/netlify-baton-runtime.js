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
  const ticketStore=await authStore.openPublicSocketTicketStore();
  if (typeof ticketStore?.replace!=="function" || typeof ticketStore?.take!=="function") {
    throw Error("Public socket ticket storage is unavailable.");
  }
  return {...pilot,ticketStore};
}

export async function loadOptionalNetlifyBatonPilot(options, warn=console.warn) {
  try {
    return await configureNetlifyBatonPilot(options);
  } catch {
    // The error may come from provider setup, JSON input, or MongoDB;
    // logging even its message could disclose credentials or settings.
    warn("Public calling unavailable. Existing accounts remain available.");
    return null;
  }
}
