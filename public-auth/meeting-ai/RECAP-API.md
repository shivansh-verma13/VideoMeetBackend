# Recap drafts API (BE-3)

Extractive, no LLM. Built only from lines both people confirmed and both approved keeping
(the `public-reviewed-history` rows). Every item quotes a sentence from one of those lines.
UI label: "Draft built from confirmed lines". Do not call it AI.

Each participant has a private draft. Nothing is shared until its owner approves it. Any edit
returns it to `draft`. Drafts expire with the lines (24 h) and are deleted when either person
removes the lines. Every request re-reads the lines.

## Routes (mount the router at `/meeting-ai`, or `/netlify/meeting-ai` for the pilot)

All require a signed-in session (401 otherwise), reply `Cache-Control: no-store`, and return the
same 404 for an outsider, unknown room, wrong epoch, expired or removed lines.
`roomId` and `epoch` are the UUIDs from `GET /meeting-ai/history`. Bodies must contain EXACTLY the
listed keys (otherwise 400). POST needs `Content-Type: application/json` (415), max 16 kb (413).

### GET /meeting-ai/recaps
200 `{meetings:[{roomId, epoch, callAt, expiresAt, lineCount, state:"draft"|"approved",
followUps:[{id, text}]}]}`, newest first, at most the six most recent kept calls; empty array when
there are none. No query (400), 401, 503. It never creates a draft. `followUps` are the included
`commitment` points of the caller's own approved draft, so the other person's recap is never read.
Available wherever the other recap routes are.

### GET /meeting-ai/recap?roomId=<uuid>&epoch=<uuid>
200 view (the draft is created on first read), 400, 401, 404, 503.

### POST /meeting-ai/recap-edit
Body: `{roomId, epoch, version, summary, items:[{id, text, selected}]}`
- `summary`: 1..2000 chars after trim. `items`: must list EVERY existing item id exactly once;
  `text` 1..500 chars after trim; `selected` boolean. Order is fixed by the server.
- 200 new view (`state:"draft"`, `version+1`, no `approvedAt`). 409 if `version` is not current.
  400 on invalid content. 404 not found.

### POST /meeting-ai/recap-approve
Body: `{roomId, epoch, version}` (explicit human action; the UI should only send it on a click).
- 200 view with `state:"approved"`, `version+1`, `approvedAt` (ms). Repeating it with the new
  version returns the same view. 409 on a stale version. 400 if the summary is empty or no item
  is selected. 404 not found.

## Hosted pilot

Off unless switched on. Render settings:

- `VIDEOMEET_PUBLIC_RECAP_DRAFTS`: `off` (default), `testers` or `on`. Missing or invalid means off.
- `VIDEOMEET_FEATURE_TESTER_IDS`: comma-separated account IDs for `testers`.

It also needs public meeting AI (`VIDEOMEET_PUBLIC_MEETING_AI=true`). Requests use the signed Netlify
routes. With the switch off the routes are 404. A signed-in account outside `testers` also gets 404.
Each account may POST 60 times a minute (429 after that). Drafts are stored in `public_recap_drafts`.
Removing a call's lines and deleting an account remove drafts whatever the switch says.

## View JSON
```
{ roomId, epoch, revision, version, state: "draft"|"approved", summary,
  items: [{ id: "i1", kind: "decision"|"commitment"|"question"|"highlight", text, selected,
            edited: boolean, sourceSegmentIds: [segmentId], speaker: "you"|"other" }],
  sources: [{ segmentId, text, speaker: "you"|"other" }],   // only lines cited by items
  generator: "extractive-v1", expiresAt: <ms>, callAt?: <ms>, approvedAt?: <ms> }   // approvedAt only when approved
```
`callAt` is when the call ended (ms since epoch). The summary text deliberately contains no calendar date,
because the server does not know the reader's timezone; format `callAt` in local time in the app.
Items are at most 8 (generated), in call order. If no line matches a cue, the first 3 lines are
used as `kind:"highlight"`. `speaker` is relative to the viewer. `edited` is true when the text no
longer matches the generated sentence.

## Mounting (BE-4)
```js
import {createMemoryCollection} from "./meeting-ai/memory-collection.mjs";   // local mode only
import {createRecapDrafts} from "./meeting-ai/recap-drafts.mjs";
import {openRecapRoutes} from "./meeting-ai/recap-routes.mjs";
const recaps = createRecapDrafts({history: baseHistory, collection: draftCollection}); // Mongo: await recaps.ensureIndexes()
const history = recaps.guardHistory(baseHistory);   // pass THIS to openPublicHistory so /history-revoke purges both drafts
app.use("/meeting-ai", openRecapRoutes(recaps, sessionUser /*, {sameOrigin} */));
```
Local mode: `createPublicReviewedHistory({enabled:true, collection:createMemoryCollection()})` and a second
`createMemoryCollection()` for drafts. `memory-collection.mjs` implements only the Mongo subset used here; it
must never back a public deployment.

Future export gating: `recaps.readApprovedForShare(actor, {roomId, epoch})` returns the owner's approved
view (selected items only) or null. It is the only sanctioned way to obtain recap content to share.
