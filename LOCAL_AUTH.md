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

Verified on one local SQLite file over HTTP, including shutdown/reopen, with fictional accounts. A production host needs persistent storage, backup/restore testing, a reviewed proxy/rate-limit setup, browser testing for same-site cookies, and operational abuse controls. This is not a shared multi-host store. Email verification, email-based reset and account administration are not included.

## Provider-free recovery codes

Accounts created via signup can generate eight 128-bit backup codes. This is **not email reset**. Users must generate and save codes while they still know their password. If they have no valid code and are locked out, this flow cannot restore access. Store the codes privately (for example in a password manager), never in logs or support messages.

- `GET /auth/recovery-codes`: current registered session only, returns `{remaining}`, never plaintext.
- `POST /auth/recovery-codes` with `{password}`: current registered session plus password, 201 `{codes:[...]}`. Response is no-store. New issuance atomically invalidates all earlier codes; the DB stores only hashes.
- `POST /auth/recover` with `{username,code,newPassword}`: signed-out supported. 204 means the password changed, all of that account’s codes and sessions were revoked, and the present cookie was cleared. Sign in with the new password and generate a new set. Invalid username/code or replay gives the same 401; all password-sensitive steps share the durable throttle.
- Account recovery is not available for environment-provisioned fixtures. No email, API provider, Notes account or billing setup is involved.

## SQLite backup and restore drill

1. Keep the live DB and its WAL/SHM in a private persistent directory with restricted OS permissions. Treat backups as credential data; use approved encrypted storage and restrict access. Never commit or send these files in chat.
2. Use SQLite’s backup API (or an approved SQLite backup utility) to create a **new** destination inside that private directory. Do not copy the live main DB alone while WAL writes are possible. Verify an isolated restore and run `PRAGMA integrity_check` before considering rollout.
3. Keep restored auth offline. A restore can roll back credential changes and resurrect sessions or unused recovery codes. In the restore copy, revoke saved sessions and codes in one transaction: `BEGIN IMMEDIATE; DELETE FROM sessions; DELETE FROM recovery_codes; COMMIT;` before exposing any restored path. Roll forward credential changes from a trusted source; if freshness cannot be proven, keep affected accounts offline until credentials are safely reprovisioned. Clearing tokens alone does **not** prove old passwords are safe.
4. The local fixture suite proved an online SQLite backup captured account records, a clean restored copy did not accept old sessions/codes, and a fictional identity could sign in. This is not evidence of managed hosting storage, production backup retention or production restore readiness.
