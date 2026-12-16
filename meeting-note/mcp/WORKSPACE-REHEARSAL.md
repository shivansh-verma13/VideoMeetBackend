# Signed-in fictional workspace → Notes MCP rehearsal

Based on VideoMeet hybrid/vector public-auth review `c4a0e9d`, this isolated experiment
reuses the MCP tool registration from `f03ccc7` and the signed Notes receiver
from Notes review `ea9e84c` without deploying any of them.

In the local fictional fixture only, `POST /auth/meeting-ai/notes-export`
accepts exactly `{proposalId, confirmation: "copy-fictional-follow-up"}`. It is
available only with an explicitly injected fictional exporter, a loopback
request, same-origin check, a real VideoMeet host session, prior explicit
preview approval of that exact proposal, and current transcript consent and
citations. The test separately simulates a Notes account linkage and approval.
The approved payload is carried into the real MCP `create_meeting_note` tool via
the official SDK in-memory transport, and into the existing Notes receiver
with an expiring signed delegation. The equivalent standalone stdio wrapper
remains unchanged in the prior review branch. The only receiving writer
is a process-memory receipt store; repeated confirmations return the same
fictional receipt and do not create a second row. The route explicitly returns
`saved: false` and a reserved `notes.example.test` link, never a real Notes URL.
Hosted public auth and Netlify proxy routes were not changed. The local status
only advertises `notesRehearsal: true` to the fixture host when the local exporter is installed.

## Reproduce

Install both isolated package locks using `npm ci --ignore-scripts` in
`public-auth` and `meeting-note/mcp` (Node 24). Point
`VIDEOMEET_NOTES_BRIDGE_ROOT` at the review checkout containing the existing
Notes `meeting-note/receiver.js` and `delegation.js` (tested at `ea9e84c`).
From the VideoMeet backend root run:

```sh
node --test meeting-note/mcp/workspace-export.test.mjs public-auth/meeting-ai.test.js
```

Set `VIDEOMEET_AI_WEB_BUILD` to the built, normal-mode frontend review directory
(verified with frontend `95eb02e`) to run the optional real Chromium sign-in,
workspace and preview-approval exercise. Supply Playwright via
`VIDEOMEET_PLAYWRIGHT_PACKAGE` or locally installed `playwright` with Chromium.
The optional browser test uses the local, host-only workspace action to cancel
once without a request, then explicitly confirm a fictional copy and see a fixture
receipt. No public save button or actual Notes screen is involved.

## Not a production bridge

Production needs separate interactive Notes-account linking and save consent tied
to verified sessions, durable immutable VideoMeet approval plus current verified
evidence and revocation, server-side signing-key lifecycle, a real Notes
transactional writer/receipt with replay handling, and a secure deployed transport
boundary. Actual Notes sign-in/popup and first-party routing must be reviewed
together; changing a flag cannot convert the fixture into a production save.
