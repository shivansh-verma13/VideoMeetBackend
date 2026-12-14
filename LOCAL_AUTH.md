# Independent VideoMeet signup and sign-in

Guest/sample use and Notes sign-in remain independent. This draft adds self-service VideoMeet signup. No production configuration, migration or deployment is included.

- The auth module uses built-in SQLite (Node 22.13+; verified on Node 24). SQLite and the auth routes are not loaded unless `VIDEOMEET_AUTH_ENABLED=true`.
- Set `VIDEOMEET_AUTH_ORIGIN` to the exact UI origin without a trailing slash; use the same localhost hostname on both sides for development. Hosted origins must use HTTPS.
- Set `VIDEOMEET_AUTH_DB_PATH` to a dedicated SQLite file inside an existing private, writable **persistent** directory outside the repository. Keep the DB, WAL and SHM private. Without it, signup returns 503 and any preprovisioned login sessions are in-memory only.
- Optional fixtures: `VIDEOMEET_AUTH_ACCOUNTS_JSON` is an array of objects with `username` and `scrypt` fields (maximum 100). The legacy `VIDEOMEET_AUTH_USERNAME` and `VIDEOMEET_AUTH_SCRYPT` configure one account. Hash format: 16-byte salt hex, colon, 64-byte hash hex (Node default scrypt). Do not commit real credentials.
- Run `npm ci` and `node --test auth.test.js`.

## HTTP contract

Use `credentials: 'include'`. Mutations require the exact Origin. The server issues an HttpOnly cookie; only the SHA-256 token hash is stored. The auth router exposes `sessionUser(req)` for same-backend adapters under the `/auth` cookie path. Never forward the cookie to Notes.

- `POST /auth/signup` with `{username,password}`: 201 plus `{authenticated:true,user:{id,username}}` and session. Username 3–64 ASCII letters/digits/hyphen/period/underscore, case-insensitively unique. Password 12–256 characters. 400 invalid input, 409 username unavailable, 429 throttled.
- `POST /auth/login`: same identity payload, 401 invalid credentials, 429 throttled.
- `GET /auth/session`: identity payload or `{authenticated:false}`.
- `POST /auth/logout`: 204 and revokes the presented session only. Reauthentication rotates the presented session; sessions expire after eight hours.

## Limits

Verified on one local SQLite file over HTTP, including shutdown/reopen, with fictional accounts. A production host needs persistent storage, backup/restore testing, a reviewed proxy/rate-limit setup, browser testing for same-site cookies, and operational abuse controls. This is not a shared multi-host store. Email verification, password recovery, and account administration are not included.
