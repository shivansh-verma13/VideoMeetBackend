# Public meeting AI release candidate

The public call pilot remains independent of meeting AI. Set
`VIDEOMEET_PUBLIC_MEETING_AI=true` only after the paired hosted rehearsal,
privacy checks, and free-tier capacity checks pass. If history initialization
fails, calling remains available and AI stays off. Disable this flag to stop
new AI sessions without disabling calls.

Captions run in the browser using the pinned Vosk English model. Shared text
requires both participants to consent and the speaker to confirm each line.
Both participants must approve the exact displayed revision before hang-up.
History expires within 24 hours, and either participant can remove it.
Retrieval builds a request-scoped sparse TF-IDF index from authorized revisions
and rechecks evidence before quoting. No hosted embedding service or persistent
vector collection is used.

Notes export additionally requires `VIDEOMEET_PUBLIC_NOTES_EXPORT=true` on
VideoMeet and `NOTES_PUBLIC_MEETING_EXPORT=true` on Notes. Both services need
distinct matching `VIDEOMEET_NOTES_PREPARE_KEY` and
`VIDEOMEET_NOTES_READ_KEY` values in their secret stores. Never commit these
values. Deploy the Notes backend before its pinned frontend release gate.
The caller can open their approved recap in Notes, sign in separately, and
confirm the save. Retries use the same owner and revision receipt.

Keep the flags off until exact-commit CI, hosted two-profile synthetic
rehearsal, withdrawal and retry checks, and a public smoke test pass. Verify the
existing free plans cannot incur charges before enabling. Roll back by turning
off the AI and Notes flags while keeping the calling pilot enabled.
