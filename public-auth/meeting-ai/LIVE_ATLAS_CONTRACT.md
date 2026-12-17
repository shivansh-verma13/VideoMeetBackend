# Live Atlas transcript candidate contract (review only)

This adapter is separate from the older pinned Atlas fixture. It is not mounted in production and never creates an index, writes transcript rows or contacts Atlas by itself. The explicit live-only query uses tenant, participant, room, consent epoch, transcript revision, current marker, pinned model and a strict expiry pre-filter; see the [MongoDB vector pre-filter docs](https://www.mongodb.com/docs/vector-search/query/aggregation-stages/vector-search-stage/?deployment-type=atlas&embedding=byo&interface=driver&language=nodejs). The consent repository is authoritative, and the search index can supply only candidate IDs and scores. The composer resolves the current exact quote itself.

Before enabling in a free isolated stage: provision a staging-only collection and configure the new search index using `liveTranscriptVectorIndex(384)`; provide a writer that only accepts current server-verified consent and uses an expiry date on each row, plus physical deletion/TTL on consent expiry or withdrawal; supply matching pinned embeddings and a least-privilege staging credential. Confirm zero retained data following withdrawal, falling back to keyword search if Atlas is unavailable. A filter is not a retention policy or a permission substitute. Validate the whole path with fictional transcripts and staged accounts before any decision to connect production. No existing index, credentials, public calling settings or production data were changed by this review.

## Writer and deletion contract

`createLiveAtlasVectorWriter` is an unwired Mongo transaction adapter. The trusted call controller, not a request body, supplies the absolute call deadline. Source lines come from the exact current consent revision. It embeds locally, writes vectors without transcript text, never extends a stored row's expiry on retry, and deletes old revisions during publish. The new collections must share a Mongo deployment/client supporting transactions. Provision the separate `liveVectorTtlIndex` for storage cleanup as defense in depth; expiry at query time is enforced separately.

All indexed-mode transitions which replace live consent or stop a call must use the transaction-aware adapter: `withdraw`, `changeRoster` (including normal close or empty roster), or `finishForRecap`. Otherwise a stale row may remain physically persisted until TTL. Do not mount the writer while the former non-indexed transitions remain reachable; a successful transactional withdrawal/close removes the old live rows atomically, and an operation that fails must not be acknowledged to the caller as committed. The production release must also exercise request admission behavior during a provider outage. The tests use the actual consent-ledger code and a transactional storage double; they do not validate Mongo retry/version, provider TTL scheduling, or a hosted index.

## Candidate integration (fictional loopback only)

An injected `loopbackLiveAtlas` (explicit fixture collection, local embedder,
dimensions and model version) connects the real $vectorSearch pipeline to the
existing during-call cited answer path. Normal startup/hosted fixture and
retained pre/post-meeting answers do not use this dependency. The ledger checks
consent and exact revision before search, around candidate resolution and
before response. Atlas rows are candidate identifiers, never trusted quotes.
The vector path defaults to 500 ms for embedding + 900 ms for database search,
with a single in-flight task at each stage and a signal for cooperative
cancellation. Busy/slow/unavailable providers use the existing lexical fallback.
Mongo also receives maxTimeMS 2500 as a remote execution ceiling, not the
request deadline. No trained ranker replaces the lexical baseline.

Before hosted dynamic retrieval may be enabled, smoke-test an isolated writable
M0 replication-capable staging database with the matching vector and TTL
indexes, a signed-in synthetic meeting and one least-privilege scoped service
role. The embedder must run the same pinned model and dimensionality at
ingest/query with measured cold/warm p95 inside the configured budgets. A trusted
signaling deadline is required for publish. All write-side roster/withdraw/
finalization transitions must use the transactional adapter; prove there is no
physical stale-vector retention after consent withdrawal or hang-up and that
Atlas index delay/outage does not break lexical answers. The writer is not
mounted here, and existing fixture credentials and indexes cannot establish
these release conditions. This does not enable vector storage for retained
recaps or Notes.

## Single-owner writer rehearsal

`createIndexedFictionalSpeech` constructs the ledger and verified signaling
controller together so roster changes, consent withdrawal, normal close and
intentional recap finalization go through the transaction-aware writer. Mount
both returned objects together; do not separately construct a raw ledger or
expose `publishLatest` as an HTTP route. A trusted internal trigger passes the
actual server call object and authenticated principal. The controller chooses
the current consent epoch/revision and server signaling deadline. A missing
deadline, a stale call, another account, a busy writer or provider failure stays
on lexical. Withdraw/close transaction failures are not converted into success.
The fixture tests prove these composition rules, not production Mongo behavior.

The next hosted gate is **one synthetic two-user smoke in an isolated writable
Atlas staging environment**. Admit both fictional accounts with a real
server-issued call deadline; publish/query the revision with the pinned model;
then withdraw or hang up and verify the vectors are physically absent and the
stale citation cannot be read. Verify rollback/retry of cleanup and fail-closed
querying before accepting a hosted mount. That gate needs explicitly authorized
staging-only writable Mongo access and provisioned Vector Search/TTL indexes;
the old pinned read-only fixture credential is not sufficient. No staging write,
credential creation or deployment is performed by this rehearsal.
