# VideoMeet cited answer composer

Runs without a provider, vector index, secret, or external service:
`node --test public-auth/meeting-ai/cited-answer-composer.test.mjs`.

Server composition pattern: `createCitedAnswerComposer({retrieve:store.search,
resolveEvidence:store.cite})`. The authenticated service supplies
`{tenantId,accountId}` and the server-authorized meeting IDs. Do not accept these
fields from the JSON request. A native vector/hybrid adapter may propose
candidates, but the same authoritative citation resolver must check exact
meeting, generation, revision, segment, current membership and consent. The
composer does not interpret a missing cite as permission to reuse ranking text.

Returns `status: cited_excerpts` with a structured body of verbatim transcript
quotes and stable exact evidence IDs, or `status: no_answer` without unsupported
claims. Release-time citation revalidation withholds the output if evidence
changes during composition. This is a deliberately conservative lexical
relevance guard and can abstain on valid semantic-only hits. It does not create
an unsourced natural-language answer, change consent, send follow-ups, write
notes or create approvals. Imperative actions direct the caller to the separate
approval workflow. Render quotes as untrusted text. The review branch does not
mount a fresh HTTP route or alter existing pilot, consent or Atlas behavior.
