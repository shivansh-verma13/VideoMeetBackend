import { openMongoAuthStore } from "../mongo-auth-store.js";
import { createVideoMeetServer } from "../server.js";
import { createServer } from "node:net";
import { once } from "node:events";

const uri = process.env.VIDEOMEET_TEST_MONGODB_URI ?? "";
if (!/^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=vmfixture$/.test(uri)) throw Error("Local test fixture required");
const reserve = createServer().listen(0, "127.0.0.1");
await once(reserve, "listening");
const port = reserve.address().port;
await new Promise(resolve => reserve.close(resolve));
const origin = "http://127.0.0.1:" + port;
const authStore = await openMongoAuthStore(uri);
const runtime = createVideoMeetServer({ auth: { origin, secure: false, accounts: new Map() } }, { authStore, now: () => Date.now() + Number(process.env.VIDEOMEET_FIXTURE_CLOCK_OFFSET ?? 0) });
runtime.server.listen(port, "127.0.0.1");
await once(runtime.server, "listening");
process.send(origin);
process.once("message", async (command) => {
  if (command !== "close") return;
  await runtime.close();
  process.disconnect();
});
