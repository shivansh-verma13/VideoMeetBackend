# Local VideoMeet auth (opt-in prototype)

VideoMeet auth is independent of Notes. Guests can still use sample flows. No signup, reset, persistence across process restarts, or configured live account is provided by this slice. The auth endpoints use one or more preprovisioned accounts for local testing and are not registered unless `VIDEOMEET_AUTH_ENABLED=true`.

Set `VIDEOMEET_AUTH_ORIGIN` to the exact UI origin (no trailing slash), `VIDEOMEET_AUTH_USERNAME` to a fictional account identifier, and `VIDEOMEET_AUTH_SCRYPT` to `<16-byte salt hex>:<64-byte scrypt hash hex>`. Use a fresh random salt and Node's default scrypt parameters. Do not put a real password or hash in committed source or pass a real password as a shell argument. For local development only, use localhost on both sides or 127.0.0.1 on both sides, with distinct ports if needed. HTTPS origins set Secure and SameSite=None; real browsers and hosting would need a deliberately reviewed same-site deployment strategy before rollout.

For more than one fictional account, set `VIDEOMEET_AUTH_ACCOUNTS_JSON` to an array of objects with `username` and `scrypt` fields (maximum 100). This takes precedence over the single-account fields; duplicate usernames ignoring case are rejected. This is configuration-based preprovisioning, not user registration.

- `GET /auth/session`: `{authenticated:false}`, or `{authenticated:true,user:{id,username}}`.
- `POST /auth/login`: JSON `{username,password}`, with the exact Origin and credentialed fetch. Returns authenticated session JSON, or 401/429. Rotates any session presented on successful login.
- `POST /auth/logout`: exact Origin and credentialed fetch, returns 204 and revokes the presented session.
- Missing feature flag: routes are not mounted. Flag on with invalid configuration: 503. No Notes cookie or credential is read. The cookie is HttpOnly and scoped to /auth; token bytes are random, only their hashes are stored.

Run local regression tests with `npm ci` and `node --test auth.test.js`. The in-process session and throttle stores intentionally reset on process exit; shared durable storage, multi-user account management, HTTPS/cookie behavior under target browser policies, and approved hosting rollout are future work. Keep the feature disabled on existing production services.
