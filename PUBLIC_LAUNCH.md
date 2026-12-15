# VideoMeet public launch readiness (account-only candidate)

## What can ship separately

- The public portfolio sample needs no account service. Use the sample frontend with no real signaling or relay and no external data.
- Optional public VideoMeet accounts are a distinct release gate. Do not provision accounts on ephemeral disks, reuse private staging storage or secrets, or send Notes credentials to VideoMeet. The Atlas option on this branch is deliberately pinned to the private staging origin and is not a public storage option.
- The invite-only real-call beta remains off for the public signup release. Its isolated account allowlist, maximum two active seats, 30-minute credentials and conservative provider budget are unchanged. Never copy its staging environment or broaden it because accounts became public.

## Public account-only service (once an eligible durable host is approved)

Use one Node replica with a durable private directory for SQLite, WAL and SHM and a single HTTPS public origin. The same origin serves the frontend, /auth/* and /videomeet/*. If a reverse proxy is used, preserve canonical Host and Origin, do not expose the upstream independently, and keep its auth ingress logs free of cookies, request bodies and recovery codes. Do not trust arbitrary forwarded client IP headers; the global signup budget still applies if the edge causes a shared source-IP limit.

1. Build the paired frontend in the Video-Meet repository: `cd frontend/webrtc && npm ci && npm run build`.
2. On the VideoMeetBackend candidate branch: `npm ci && npm test`; start only with `node index.js`.
3. Backend configuration names: `VIDEOMEET_AUTH_ENABLED`, `VIDEOMEET_AUTH_ORIGIN`, `VIDEOMEET_AUTH_DB_PATH`, optional `VIDEOMEET_UI_DIR`, `VIDEOMEET_PUBLIC_SIGNUP`, and host-provided `PORT` / `HOST`. Set the canonical public HTTPS origin with no trailing slash and a persistent non-UI DB path in a private directory. Keep signup disabled until the account/privacy gates below pass, then explicitly enable it. Do not set `VIDEOMEET_ALLOW_INSECURE_LOOPBACK`, `VIDEOMEET_STAGING_MONGODB_URI`, `VIDEOMEET_INVITE_BETA` or any relay environment variables on this public release.
4. Verify `GET /videomeet/config` reports `mode: product` and `callMode: off`. There must be no relay mode, no issued credentials, and no Engine.IO access even with a signed-in session. The sample route should remain independently usable. The secure-account signup gate also applies a 20-attempt shared window of 24 hours, in addition to existing per-source and concurrent expensive-verification limits; exhaustion must not prevent existing sign-ins.

## Account and privacy gates before opening signup

- Fictional-account smoke: sign up, sign out/in, restart the service and confirm durable accounts; create and use a saved recovery code and confirm existing sessions are revoked. No recovery mail or shared Notes identity is provided. Verify account cookie flags and exact-origin refusal behind the intended HTTPS edge.
- Document personal data retained (username, derived credentials, server-side session/retry/recovery records), retention and a verified account-deletion/support path before admitting real users. This branch does not introduce self-service account deletion or email recovery.
- Verify a protected, encrypted SQLite backup and a restore into a separate disposable directory with fictional data; keep backup, WAL and SHM outside static UI and repository. Restrict file and folder access to the account-service operator. Define the operator responsible for incident response, backups and request limits.
- Turn off public signup if ingestion or abuse exceeds the pilot budget. Keep all real call features explicitly off until an approved separate free-host and invite-only plan is verified.
