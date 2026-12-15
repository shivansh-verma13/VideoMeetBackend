import { createVideoMeetServer, readVideoMeetConfig } from "./server.js";

const config = readVideoMeetConfig();
const port = Number(process.env.PORT || 5000);
const host = process.env.HOST || (config.auth && !config.auth.secure ? "127.0.0.1" : "0.0.0.0");
if (config.auth && !config.auth.secure && !["127.0.0.1", "::1", "localhost"].includes(host)) {
  throw new Error("Insecure test mode can only bind to loopback.");
}
let authStore;
if (config.auth?.mongoUri) {
  try {
    const { openMongoAuthStore } = await import("./mongo-auth-store.js");
    authStore = await openMongoAuthStore(config.auth.mongoUri,{mode:config.auth.mongoMode});
  } catch {
    console.error("VideoMeet authentication database is unavailable.");
    process.exit(1);
  }
}
let beta;
try {
  const {configureInviteBeta} = await import("./beta-runtime.js");
  beta = await configureInviteBeta({env:process.env,config,authStore});
} catch (error) {
  // The provider key must never appear in startup output.
  console.error("VideoMeet beta configuration is invalid; keep the beta disabled and verify private settings.");
  await authStore?.close();
  process.exit(1);
}
const runtime = createVideoMeetServer(config, { authStore, ...beta });
runtime.server.listen(port, host, () => console.log(`VideoMeet listening on ${host}:${port}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => runtime.close());
