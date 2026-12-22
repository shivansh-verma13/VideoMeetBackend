# Frontend contract: call links and local meeting AI

What the browser can rely on. Socket events are in `CALL-ROOMS.md`; the recap view and its rules are in
`meeting-ai/RECAP-API.md`. Call links, recap drafts and the config fields `callLinksEnabled`,
`recapDraftsEnabled`, `localMeetingAI` and `localIceServers` are local only. The public pilot (Netlify)
has none of them; its other `/meeting-ai` paths are unchanged.

## Start it

```powershell
cd VideoMeetBackend\public-auth
$env:VIDEOMEET_UI_DIR = "C:\path\to\webrtc\vite-build"   # or \build; it must contain index.html
node release/start-local.js                               # --help lists every setting
```

- Open exactly `http://127.0.0.1:5055/screening`. `localhost` is a different origin and gets 403
  (to use it, set `VIDEOMEET_AUTH_ORIGIN=http://localhost:5055`). A dev server on another port also gets 403.
- App, API and Socket.IO share this one origin. Set `PORT` to change the port.
- Accounts are kept in `~/.videomeet-local/auth.sqlite`. For a throwaway run, set `VIDEOMEET_AUTH_DB_PATH`
  to a new temporary file.
- Call links, kept lines and recaps are in memory. Restarting the server clears them.
- Sign-up, sign-in and recovery share a limit of 5 attempts a minute for each IP address. Test scripts
  that create many accounts must wait or reuse them.

## GET /videomeet/config (local)

```json
{ "mode": "product", "callMode": "local-test", "signupEnabled": true, "callLinksEnabled": true,
  "publicMeetingAI": true, "recapDraftsEnabled": true, "localMeetingAI": true,
  "semanticSearchModel": "potion-base-2M", "localIceServers": [] }
```

| Field | Present when | What to do |
|---|---|---|
| `callLinksEnabled` | local calls | Offer "Start a call" (`POST /videomeet/calls`) and `?call=` links |
| `publicMeetingAI` | `VIDEOMEET_LOCAL_MEETING_AI=true` (launcher default) | Supply the caption runtime and history client |
| `recapDraftsEnabled` | same | Show "Review draft recap" |
| `localMeetingAI` | same | Marks local storage: lines are lost on restart |
| `semanticSearchModel` | the bundled model loaded | Optional label |
| `localIceServers` | `VIDEOMEET_LOCAL_ICE=none` (launcher default) | Pass `{iceServers: []}` to the peer |

Absent means off. Never infer a feature from the URL.

In local mode there is no socket ticket, relay or lease. Captions, the shared deadline and
`disposition:"hangup"` must depend on the link call and the supplied runtime, not on `getSocketTicket`:

- **Deadline:** `expiresAt` in the `calluser` ack, `calluser` event and `callaccepted` event.
- **Hang-up:** send `endcall {callId, disposition:"hangup"}`. Lines are kept only after this (or after the
  host closes the link). Wait for `callended` before disconnecting the socket: disconnecting in the same
  tick can overtake the hang-up, and then nothing is kept.
- **Meeting AI** exists only for calls made through a link. A call by socket ID has no deadline, so
  `GET /meeting-ai/call` is 404.

## Call links

Session cookie required. Both need the `Origin` header, which browsers add to `fetch` POST and DELETE.

| Request | Replies |
|---|---|
| `POST /videomeet/calls`, no body | 201 `{callId, expiresAt}`; 401 `{code:"sign_in_required"}`; 403 wrong origin; 429 `{code:"TRY_AGAIN_LATER"}` (3 active or 20 an hour); 503 `{code:"calls_unavailable"}` |
| `DELETE /videomeet/calls/:callId` | 204 closed; 401; 403 wrong origin; 404 for anyone but the host, or an unknown or expired link |

The server returns an ID, not a URL. The page link is `<origin>/screening/live?call=<callId>`. Treat it as
a secret: do not log it. `expiresAt` is in milliseconds, 2 hours after creation.

## Meeting AI (same paths as the pilot, plus the three recap routes)

All need a session (401) and reply `no-store`. Requests from another origin get 403, and so does a POST
without `Origin`. POST bodies are JSON with exactly these keys.

| Request | Body or query | Replies |
|---|---|---|
| `GET /meeting-ai/call` | | 200 `{roomId, expiresAt, optedIn, consentVersion, bothOptedIn, sharedLines, transcriptRevision, keepVersion, keepApproved, bothKeepApproved}`; 404 no call |
| `POST /meeting-ai/call-consent` | `{roomId, optedIn, consentVersion}` | 200 same state; 409 |
| `POST /meeting-ai/call-speech` | `{roomId, operation:"confirm", clientLineId, text, consentVersion}` | 200 `{segmentId, revision}`; 409 |
| `POST /meeting-ai/call-speech` | `{roomId, operation:"ask", question, consentVersion}` | 200 cited answer; 409 |
| `POST /meeting-ai/call-keep` | `{roomId, approved, transcriptRevision, keepVersion}` | 200 same state; 409 |
| `GET /meeting-ai/history` | | 200 `{recap, recaps:[{roomId, epoch, revision, canExport, expiresAt, lines}]}` |
| `POST /meeting-ai/history-revoke` | `{roomId, epoch}` | 204 (also deletes both recap drafts); 404 |
| `POST /meeting-ai/speech/retained-answer` | `{question}` | 200 cited answer or `no_answer` |
| `GET /meeting-ai/recap` | `?roomId=&epoch=` | 200 recap view; 404 |
| `POST /meeting-ai/recap-edit` | `{roomId, epoch, version, summary, items:[{id, text, selected}]}` | 200 view; 400; 404; 409 |
| `POST /meeting-ai/recap-approve` | `{roomId, epoch, version}` | 200 view; 400; 404; 409 |

- Saving is asynchronous. After a hang-up, retry `GET /meeting-ai/history` for a few seconds.
- `canExport` is true for the link's host. Export to Notes does not exist locally (404), so hide it.
- Changing the consent of either person to off clears all lines, and both must agree again.
