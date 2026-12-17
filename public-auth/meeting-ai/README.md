# Signed-in local meeting intelligence experiment

This uses the actual VideoMeet account application and session cookie. It is off
by default. It is intentionally not enabled on the hosted app, via the signed
Netlify proxy, or with secure auth mode. It does not read call media, recordings
or real meeting records.

For a controlled local harness, pass a server-owned `meetingAIFixture` to
`createVideoMeetServer(config, { meetingAIFixture })` and bind to loopback. Use the
real account IDs from an isolated local VideoMeet test database. The fixture
must contain `ownerId`, `participants` (at least two, including the owner), and a
`current` fictional record with a revision and segments. A `prior` record is
optional and must belong to the owner and carry granted consent before it is
searchable. See `meeting-ai.test.js` for the executable setup.

Use GET `/auth/meeting-ai/status` and POST `/auth/meeting-ai/:action` on the local
app origin. The account cookie authenticates the caller; the server roster
authorizes their role. Before: prior citations are owner-only. During: both
accounts must consent before searching only revealed fixture segments.
After: an owner can explicitly approve a cited draft for preview only;
revocation invalidates existing approval and no save route exists.

Local BM25 with conservative synonym expansion is the default. No paid model,
vector provider, external API, or Notes dependency is used. A hosted production
rollout needs authoritative call membership, consent storage and revocation
policy, an approved real transcript source, and separately reviewed deployment.


The local fixture repository now uses a separate SQLite file alongside the
auth fixture database. It partitions snapshots by server-generated run scope,
meeting, exact revision and authorized account. It stores a current fictional
record only after the full roster consents, and revocation clears its text and
membership before returning. The prior record is independently consented and
owner-only. The app reopens new consent state on restart; it does not restore an
approved participant roster from a previous runtime. Use only disposable
fictional databases; interrupted processes can leave inaccessible fixture rows.
The repository name is exposed neither as a route nor as an input to ranking.
An owner can reject the current draft explicitly; reject or approve consumes
that draft, with no persistence or outbound action.

### Retained evidence in the signed-in loopback rehearsal

`POST /meeting-ai/speech/retained-answer` accepts `{question}` before a future
call (latest unanimously approved retained evidence for the signed-in
participant) or `{roomId,epoch,revision,question}` after the current call (its
retained evidence must match exactly). It uses the same cited, read-only
response as `/meeting-ai/speech/answer`. Without a retained revision, with a
stale pointer, or after withdrawal or expiry, it returns 404. Vector candidates
are optional hints; exact transcript evidence must still be readable from the
consent ledger and the lexical path stays available if vector retrieval fails.
This route is loopback-only and fictional-only. It does not create Notes or
publish any content.
