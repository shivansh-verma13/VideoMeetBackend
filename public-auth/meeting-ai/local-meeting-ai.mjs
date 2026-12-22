import { createMemoryCollection } from "./memory-collection.mjs";
import { createPublicReviewedHistory } from "./public-reviewed-history.mjs";
import { createRecapDrafts } from "./recap-drafts.mjs";

// LOCAL MEETING-AI MODE (VIDEOMEET_LOCAL_MEETING_AI=true). Runs the real consent, transcript,
// keep, history and recap code against in-memory storage, for one computer only.
// Everything here fails closed: any sign of a hosted, HTTPS, Mongo or non-loopback setup throws.

const FLAG = "VIDEOMEET_LOCAL_MEETING_AI";
const set = value => typeof value === "string" && value !== "" && value.toLowerCase() !== "false";
const refuse = reason => { throw new Error(FLAG + "=true is for a loopback-only local run. " + reason); };

export function isLoopbackAddress(address) {
  return typeof address === "string" && (address === "::1" || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/i.test(address));
}

// A platform variable or a shared database means this is not somebody's own computer.
const HOSTED = ["RENDER", "NETLIFY", "VERCEL", "DYNO", "FLY_APP_NAME", "K_SERVICE", "KUBERNETES_SERVICE_HOST",
  "VIDEOMEET_PUBLIC_MONGODB_URI", "VIDEOMEET_STAGING_MONGODB_URI", "VIDEOMEET_NETLIFY_PROXY_ENABLED"];

// Names the setting only: values can hold credentials.
export function hostedReason(env) {
  if (env.NODE_ENV?.toLowerCase() === "production") return "NODE_ENV is production.";
  const found = HOSTED.find(name => set(env[name]));
  return found ? found + " is set." : null;
}

export function assertNotHosted(env) {
  const reason = hostedReason(env);
  if (reason) refuse(reason);
}

export function assertLocalAuth(auth) {
  if (!auth) refuse("Local accounts are not configured.");
  if (auth.secure || !["localhost", "127.0.0.1"].includes(new URL(auth.origin).hostname)) {
    refuse("The VideoMeet origin must be http://127.0.0.1 or http://localhost.");
  }
  if (auth.mongoUri || !auth.dbPath) refuse("Accounts must use the local SQLite file.");
}

export function readLocalMeetingAI(env, auth) {
  const value = env[FLAG];
  if (value == null || value === "" || value === "false") return false;
  if (value !== "true") throw new Error(FLAG + " must be true or false.");
  assertNotHosted(env);
  assertLocalAuth(auth);
  if (env.VIDEOMEET_ALLOW_INSECURE_LOOPBACK !== "true") refuse("Set VIDEOMEET_ALLOW_INSECURE_LOOPBACK=true as well.");
  return true;
}

// The configured origin says nothing about the bind address, so the address is checked
// once it is known. Listening on a LAN address closes the server and raises "error".
export function requireLoopbackListener(server) {
  server.prependListener("listening", () => {
    const address = server.address();
    if (isLoopbackAddress(address?.address)) return;
    server.close();
    server.closeAllConnections();
    server.emit("error", new Error(FLAG + "=true is for a loopback-only local run. Listen on 127.0.0.1."));
  });
}

export function createLocalMeetingAI({ now = Date.now, semantic } = {}) {
  const base = createPublicReviewedHistory({ enabled: true, collection: createMemoryCollection({ now }), now });
  const recaps = createRecapDrafts({ history: base, collection: createMemoryCollection({ now }), now });
  // The guarded history also deletes both people's drafts when the lines are removed.
  return Object.freeze({ enabled: true, history: recaps.guardHistory(base), recaps, semantic });
}
