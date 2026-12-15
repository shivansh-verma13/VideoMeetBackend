# VideoMeet staging accounts on MongoDB

Optional, private staging only. No SQLite migration or production changes.

- Set `VIDEOMEET_STAGING_MONGODB_URI` in the private Render service's secret environment, never in Git or a frontend build. It replaces `VIDEOMEET_AUTH_DB_PATH` and cannot be combined with preconfigured accounts. Only the known private Render origin is accepted. Server startup fails rather than falling back to ephemeral auth.
- The driver opens one bounded connection pool with TLS for Atlas. It uses only the fixed `videomeet_staging` database. Give its database user read/write on that database only, limited to the staging cluster; allow only the staging service's outbound CIDRs rather than all addresses.
- Keep the tester admission gate ahead of browser routes and Socket.IO. Rejoin through a fresh admission after a hosted restart, preserving the original sign-in cookie to check durability. Use a fictional account and do not carry over the deprecated pilot's temporary accounts.
- Verify signup, the same cookie after a service restart, logout and recovery revocation, and a case-insensitive duplicate rejection. Do not report local fixtures as an Atlas pass.
- To roll back the private preview, restore its previous gated build and remove the Mongo secret from that service. This does not delete the Atlas project or data.

`npm test` runs SQLite, HTTP, and Socket.IO regressions. To also run the process-restart test, point `VIDEOMEET_TEST_MONGODB_URI` at a fresh loopback replica set named `vmfixture` (the test deliberately rejects hosted URLs).
