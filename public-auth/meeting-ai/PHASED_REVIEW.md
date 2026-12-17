# Meeting intelligence: private integration review

No production flags, call transport, account policy, or provider settings are changed by this branch. The speech/review routes are for a signed-in, same-origin, explicit fictional loopback configuration; a hosted fixture preview is not permission to mount real meeting data.

| Phase | Contract | Evidence |
| --- | --- | --- |
| Before | POST retained-answer with question; retained-draft with kind brief | Server chooses the user's latest jointly retained, unexpired meeting; no browser-selected tenant. |
| During | POST answer with the exact current room, epoch, revision and question | Server validates live roster and unanimous consent; citations reference exact authoritative segments. Optional bounded vector candidates are untrusted IDs and fall back to lexical search on outage. |
| After | POST retained-answer or retained-draft with expected room/epoch/revision | Server rejects stale, revoked and unrelated retained transcripts. Draft items are unapproved and no route here saves notes. |

The capability endpoint returns only session-bound identifiers and revision numbers, never transcript text. It discloses active-call scope only after joint consent and after a speech revision exists. Every answer or draft rechecks consent and the exact revision independently. Frontend review clients require same-origin and explicit private review activation, cancel requests when consent/call/revision changes, and expose no write tools.

## Before a hosted live-data release

- Confirm no-install recognition on supported browsers, including representative mobile cold start, CPU/memory and ongoing media. The local Vosk candidate has a sizable first-download payload; confirm distribution notices before hosting. Verify both participants' captions on the same call and no raw ASR audio egress.
- Set up a writable *isolated staging* Atlas index and TTL. Bind vector rows to the authoritative lifespan and revision; own invalidation/withdrawal/hang-up in one trusted lifecycle; verify actual embedding and Atlas latency and the lexical fallback. A pinned hosted fixture or a fake provider test does not verify dynamic retrieval for a real call.
- Keep recap retention explicit, seal through a trusted signed-in call end, and verify expiry and withdrawal. A new question in a call must stay read-only.
- Connect the exact-revision Notes reader to persistent approvals and authenticated service-to-service preparation. Prove distinct VideoMeet/Notes sign-in, cancellation, same-note retry and owner isolation across hosted apps before enabling any Notes export for users.
