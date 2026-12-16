# Separate, default-off Netlify calling review

The signed account proxy and this candidate are separate. Existing production
startup still never injects a live call pilot. Do not deploy or turn on either
route as part of the signup release. The review is stacked on the signed proxy
because its verified production-site ingress is a dependency.

- The browser opens the named Netlify production site, `https://videomeeet.netlify.app`.
  Account cookies remain on that site, `Secure`, `HttpOnly`, `SameSite=Strict`.
- After the tester selects Start and grants live setup consent, send same-origin
  POST to `/videomeet/relay` with `X-VideoMeet-Live-Consent: yes`. A future narrow
  Netlify rule must forward this and the ticket path to the matching signed
  `/netlify/videomeet/*` backend paths, never forward arbitrary paths. Respect
  `readyAt` when present and refuse expired leases. No media setup before consent
  and successful lease readiness.
- Then POST same-origin `/videomeet/socket-ticket` with the same consent header.
  The signed canonical request must carry a still-valid public account cookie;
  the same durable account session and current relay-seat lease must both match.
  A new request replaces any prior unused proof for that session. The no-store
  response is `{ticket,expiresAt}`; ticket lives for 20 seconds, stored hashed,
  and is consumed atomically from the public-only Mongo collection. Never cache,
  persist, log or put it in a URL.
- Connect directly to Render using its exact advertised `signalingOrigin`,
  forcing Socket.IO `transports:["websocket"]`, `upgrade:false`, `reconnection:false`,
  and passing `auth:{ticket}` in the Socket.IO CONNECT frame. Do not manually
  forward any cookie to Render; the backend never reads WebSocket cookies for
  this Netlify path. Exact browser Origin and upstream Host are checked at
  upgrade; arbitrary query fields and polling aren't accepted. Request a new
  proof from the verified app for a user-initiated retry.
- At most one live socket per account on the single supported runtime; the
  existing two-seat lease policy remains authoritative. Losing a session, lease
  or store connection disconnects the socket during signalling or periodic
  sweep. Existing provider hard cutoff / no-card plan remain independent, and
  there is no automatic fallback to unrelayed calls.

The only runtime dependency is an explicitly injected approved public relay
pilot (`isAvailable`, `checkout`, `canSignal`) paired with a public account
`openPublicSocketTicketStore()`. There is deliberately no launch flag/provider
key wired into the account service here. A later minimal integrated review must
compose this with the independently approved relay policy and reviewed browser
adapter plus the two exact Netlify rewrites. Keep upstream signing verification
from the account PR. Confirm actual Netlify forwarded original Origin, cookie
host and credentialed same-origin route, and admission/revocation on Render
before opening outside calls. The existing private live-provider test remains
required for actual bidirectional audio and video, plus expiry while relaying.
Do not claim live or public readiness from loopback signaling fixtures.

## Composed review candidate

`release/start-public-netlify-call-pilot.js` wires the existing opt-in Baton
policy and the independent public account ticket collection. This is an
alternate review entry point, not the current account-service start command.
It requires exact canonical signed Netlify ingress and the Baton attestations
described in [the pilot runbook](PUBLIC_BATON_CANDIDATE.md). Bad or missing
settings fail closed for calling without disabling account access. No changes
are required to the existing signup/cookie policies.

Local evidence (no external provider):
`node --test public-baton.test.js netlify-call-tickets.test.js netlify-proxy.test.js`.
The integrated fixture executes the actual credential signer and caps while
substituting a fictional quota observation, session store and atomic stores:
two seats, third refused, independent TURN identities, two signaling directions
without reloading, session/lease revocation, and calls-off after quota staleness.
It does not allocate TURN traffic or claim actual media/device readiness.

The remaining gated check is one private two-device video/audio call through
the same dedicated Free/no-card relay, reverse redial, then observe relay and
signaling closing at expiry while a call is active. It needs a valid independently
approved provider scope and an authorized network/device window. Do not consume
quota to simulate a monthly ceiling. Baton documents that Free pauses relay at
100 GB/month, but has no documented machine-readable usage endpoint. A 15-minute
freshness window still requires an operator observation, so this is not an
always-on offering.
