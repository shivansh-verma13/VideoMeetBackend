# VideoMeet signaling and VideoMeet accounts

Requires Node.js 22.13+ (Node 24 recommended). `npm ci` and `npm test` run
the auth, room admission and two-client signaling checks with fictional users.

Product mode uses a **single canonical origin** for the UI, account API and
Socket.IO. Build the frontend and set `VIDEOMEET_UI_DIR` to its output folder,
or serve it behind the same HTTPS reverse proxy, forwarding `/videomeet/*`,
`/auth/*` and `/socket.io/*` while preserving Host, Origin and Upgrade.
Do not expose the backend origin independently. No wildcard CORS or anonymous
socket admission. Signed-in VideoMeet users share an opaque call ID directly
with their intended participant; this pilot supports two people per call.
A sign-out, password recovery, or expiry revokes the signaling session; an
idle expired socket is disconnected on the periodic session check. Notes
accounts remain independent; this server does not advertise recap export.

Required product settings:

- `VIDEOMEET_AUTH_ENABLED=true`
- `VIDEOMEET_AUTH_ORIGIN=https://your-videomeet-host` (no path or trailing slash)
- `VIDEOMEET_AUTH_DB_PATH=/persistent/private/videomeet.sqlite`: a writable
  persistent directory outside the static UI directory. Run one replica only.
  The current free Render service uses an ephemeral filesystem; no eligible
  persistent hosted database or volume is provisioned for these accounts. Do not
  use it for durable production accounts unless suitable storage is available.
- `VIDEOMEET_UI_DIR=/absolute/path/to/frontend/build` if serving the UI directly.
- `PORT` / `HOST` as required by the runtime. Use HTTPS at the edge.

For local verification only, set the origin to `http://127.0.0.1:<PORT>`
and `VIDEOMEET_ALLOW_INSECURE_LOOPBACK=true`; bind to loopback and use a
temporary database. The dev UI can proxy the API and websocket to this server
only if its browser origin/Host match the configured origin. Without product
configuration, the public boot endpoint reports sample mode and signaling
does not accept clients. The recovery-code API does not use Notes or email.
This branch does not provision storage, TURN, deployments or paid services.
Cross-network media and production hosting remain release checks.
