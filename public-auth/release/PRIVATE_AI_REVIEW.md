# Dedicated private VideoMeet AI staging review
This is a separate entrypoint, not the production auth-only launcher. The only
supported external origin is https://videomeet-ai-staging.onrender.com, matching
Render's RENDER_EXTERNAL_URL when provided. No production front, host, database,
Netlify auth/proxy configuration, real call, relay, note writer or provider is added.

Prepare a built review frontend under public-auth/ui (from its vite-build);
install the locked public-auth dependencies. Entrypoint: npm run
start:private-ai-review. Configure VIDEOMEET_AI_PRIVATE_STAGING=true,
VIDEOMEET_AI_PRIVATE_STAGING_ORIGIN=https://videomeet-ai-staging.onrender.com,
VIDEOMEET_AI_PRIVATE_HOST_SCRYPT and VIDEOMEET_AI_PRIVATE_GUEST_SCRYPT. The last
two are distinct existing VideoMeet-format scrypt salt:hash strings, never
plain passwords. Share the disposable corresponding passwords only through the
approved private credential mechanism. Logins are fictional-ai-host and
fictional-ai-guest. Signup is denied; sessions use HTTPS Secure, host-only cookies;
the service initializes and discards its own ephemeral SQLite only.

Leave VIDEOMEET_AI_ATLAS_READONLY_URI unset unless the separately approved
read-only role can find the exact fictional documents in Atlas database
videomeet_ai_staging, collection transcript_vectors. The only selected
index is videomeet_transcript_vectors. Use a mongodb+srv URI with the exact database path, no query options other than optional authSource=admin. Stage the reviewed offline
atlas-fixture-manifest.py output at meeting-ai/private-atlas-fixtures.json
alongside the launcher, and set VIDEOMEET_AI_ATLAS_FIXTURE_SHA256 to the reviewed
raw file SHA-256. The launcher checks all three Atlas documents by their exact
IDs, scoped metadata, and embeddings. Use the recovered actual stored values (including any 1/512 quantization); do not substitute regenerated/unquantized values. The fixture norm check accommodates that rounding but each stored component must still match its pinned value; it then probes the fixed pinned query
with the scoped index. It cannot create or modify a document or index. No
generic cluster/URI/URL fallback applies. Readiness is fail-closed if the
credential, validated manifest, docs or scoped probe are absent.

Only the built-in question “What day did the team move the moon sail launch to?”
uses the pinned MiniLM fixture query vector. Other questions use local lexical
retrieval once staging readiness has passed. Atlas results provide only
candidate identities, re-resolved against this run's exact consenting and
revealed fictional transcript. The launcher has no real model, no capture,
no hosted Notes export, and never writes to Atlas or actual Notes.
Use node --test release/start-private-ai-review.test.js
meeting-ai/private-staging-atlas.test.js for local fictional tests only.

Disable the private preview service to roll it back; no production flags,
resources or account storage are shared.
