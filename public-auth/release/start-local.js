import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hostedReason } from "../meeting-ai/local-meeting-ai.mjs";
import { createVideoMeetServer, readVideoMeetConfig } from "../server.js";

// Runs the whole VideoMeet app on this computer only. No deploy script uses this file.
const HOST = "127.0.0.1";
const DEFAULT_PORT = "5055";
const defaultDb = () => join(homedir(), ".videomeet-local", "auth.sqlite");

export const HELP = `Run VideoMeet on this computer only (app, accounts, calls, captions and recaps).

  node release/start-local.js            start (from the public-auth folder)
  node release/start-local.js --help     show this help

Environment variables, all optional:
  PORT                          Port to use. Default ${DEFAULT_PORT}.
  VIDEOMEET_UI_DIR              Folder with the built frontend (it must contain index.html).
                                Without it, only the API runs.
  VIDEOMEET_AUTH_ORIGIN         Address you open in the browser. Default http://${HOST}:PORT.
                                Only http://${HOST}:PORT or http://localhost:PORT is allowed,
                                and you must open exactly this address.
  VIDEOMEET_AUTH_DB_PATH        SQLite file for local accounts, outside the frontend folder.
                                Default: .videomeet-local/auth.sqlite in your home folder.
  VIDEOMEET_LOCAL_MEETING_AI    true (default) or false. Captions with consent, kept lines and
                                draft recaps. Kept lines and recaps are in memory: they are
                                lost when you stop the server, and expire after 24 hours.
  VIDEOMEET_LOCAL_ICE           none (default) uses no STUN server, for browsers on this
                                computer. default uses the browser library's public servers.
  VIDEOMEET_SENTENCE_SEARCH     true (default) or false. The bundled offline model for asking
                                about meetings. With false, search matches words only.

PowerShell example:
  $env:VIDEOMEET_UI_DIR = "C:\\path\\to\\webrtc\\vite-build"
  node release/start-local.js

The server always listens on ${HOST}. It refuses to start with NODE_ENV=production, on a
hosting platform, or with a VideoMeet MongoDB address set.
`;

export function localLaunchEnv(env) {
  const stop = reason => { throw new Error("The local launcher is for your own computer only. " + reason); };
  const hosted = hostedReason(env);
  if (hosted) stop(hosted);
  const port = env.PORT || DEFAULT_PORT;
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error("PORT must be a number from 1 to 65535.");
  const origin = env.VIDEOMEET_AUTH_ORIGIN || `http://${HOST}:${port}`;
  // Compare as origins, because a browser drops ":80" from http addresses.
  if (![HOST, "localhost"].some(name => new URL(`http://${name}:${port}`).origin === origin)) {
    stop(`VIDEOMEET_AUTH_ORIGIN must be http://${HOST}:${port} or http://localhost:${port}.`);
  }
  const ice = env.VIDEOMEET_LOCAL_ICE || "none";
  if (!["none", "default"].includes(ice)) throw new Error("VIDEOMEET_LOCAL_ICE must be none or default.");
  const uiDir = env.VIDEOMEET_UI_DIR ? resolve(env.VIDEOMEET_UI_DIR) : "";
  if (uiDir && !existsSync(join(uiDir, "index.html"))) {
    throw new Error("VIDEOMEET_UI_DIR has no index.html: " + uiDir + ". Build the frontend first.");
  }
  // Built from scratch, so no other VideoMeet setting in this shell can change local mode.
  return {
    PORT: port,
    VIDEOMEET_AUTH_ENABLED: "true",
    VIDEOMEET_AUTH_ORIGIN: origin,
    VIDEOMEET_ALLOW_INSECURE_LOOPBACK: "true",
    VIDEOMEET_AUTH_DB_PATH: resolve(env.VIDEOMEET_AUTH_DB_PATH || defaultDb()),
    VIDEOMEET_UI_DIR: uiDir,
    VIDEOMEET_LOCAL_MEETING_AI: env.VIDEOMEET_LOCAL_MEETING_AI || "true",
    VIDEOMEET_LOCAL_ICE: ice,
    VIDEOMEET_SENTENCE_SEARCH: env.VIDEOMEET_SENTENCE_SEARCH || "true",
  };
}

async function start() {
  const env = localLaunchEnv(process.env);
  const config = readVideoMeetConfig(env);
  let semanticSearch;
  if (config.localMeetingAI && env.VIDEOMEET_SENTENCE_SEARCH !== "false") {
    try {
      const { loadSentenceSearch } = await import("../meeting-ai/sentence-search.mjs");
      semanticSearch = await loadSentenceSearch();
    } catch { console.warn("Sentence model unavailable. Questions about meetings match words only."); }
  }
  mkdirSync(dirname(env.VIDEOMEET_AUTH_DB_PATH), { recursive: true, mode: 0o700 });
  const runtime = createVideoMeetServer(config, { semanticSearch });
  const fail = async error => {
    console.error(error.code === "EADDRINUSE"
      ? `Port ${env.PORT} is already in use. Stop the other program, or set PORT to another number.` : error.message);
    process.exitCode = 1;
    await runtime.close().catch(() => {});
  };
  runtime.server.once("error", fail);
  runtime.server.listen(Number(env.PORT), HOST, () => {
    console.log(`VideoMeet is running at ${config.auth.origin}${config.uiDir ? "/screening" : ""}`);
    console.log(config.uiDir ? "App: " + config.uiDir : "App: not served (set VIDEOMEET_UI_DIR to the built frontend).");
    console.log("Accounts: " + env.VIDEOMEET_AUTH_DB_PATH);
    console.log(config.localMeetingAI ? "Meeting AI: on. Kept lines and recaps are lost when you stop the server." : "Meeting AI: off.");
    console.log("Press Ctrl+C to stop.");
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => runtime.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) console.log(HELP);
  else if (args.length) {
    console.error("Unknown option. Run with --help to see the settings.");
    process.exitCode = 2;
  } else {
    try { await start(); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
