# Private synthetic HTTP restart review

This entrypoint is for one existing Render staging service only. It is not
referenced by production. No microphone, camera, external model provider,
vector query, or Notes service is used. A Notes receipt proves authorization,
not a note write. The data is a single server-supplied fictional line, not
user-uploaded content. Participants sign in separately and consent separately;
the host must confirm that line before it becomes evidence.

## Hosted verification prerequisites

- Record and verify the existing staging deploy ID, SHA, root/build/start,
  health check, branch, autodeploy and environment group assignments. Confirm
  the current build can be restored before allowing an overlay. Do not
  overwrite the current release without scoped authorization and a rollback
  operator. The timer stops the rehearsal, but does not restore Render.
- Use the existing exact service and HTTPS origin verified by the launcher.
  Keep the rehearsal ceiling of ten minutes including build/restart time.
  Do not extend it to make a failed test pass.
- Use a separate temporary staging Atlas credential limited to
  `videomeet_ai_staging`: `fictional_consent_v1`,
  `fictional_latest_recap_v1`, and `fictional_export_approvals_v1` only.
  This build initializes exact and TTL indexes on those collections; it
  needs the corresponding index privileges, but no Atlas administration
  access, Notes DB, vectors collection or production rights. Install the
  resulting URI only in the private service environment, never in chat or
  a commit. The launcher refuses to inherit existing public or AI settings.
- From the staging entrypoint's working directory `public-auth`, run
  `node release/isolate-private-synthetic-review.mjs`. The startup path
  requires the exact isolated URI, does not fall back to SQLite, and validates
  storage before listening. No production start command changes.

## Acceptance

Capture the same citation in the in-room answer, recap, and next-meeting brief.
Approve the exact draft and separately opt in; note down the opaque fictional
test receipt before restart. Restart the staging process with unchanged
deadline and fixture credentials, sign in again, and verify the exact citation
and receipt still work. The other account must not be able to use the receipt.
Withdrawal must stop both recap and authorization reads. At cutoff verify
access denies and restore the exact prior deploy and settings, verify the
previous preview behavior, and revoke access/remove the temporary rehearsal
data. An HTTP 200 on the production shell is not evidence of restoration.

For local verification, use a fresh disposable loopback Mongo replica set
named `vmfixture` and set `VIDEOMEET_MONGO_FIXTURE_PORT` to its test port
in 37000–37999. Run `node --test release/private-synthetic-restart.test.mjs`
from `public-auth`. This checks the HTTP contract with actual MongoDB and
new server/browser sessions, but does not test Render ingress or Atlas.
