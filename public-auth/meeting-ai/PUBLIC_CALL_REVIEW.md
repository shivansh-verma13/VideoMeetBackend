# Public call AI review

The public launcher does not enable this integration. It is mounted only when
a public pilot with signed Netlify ingress explicitly enables the adapter.
This candidate accepts speaker-confirmed text only, not audio. The server
assigns the call, user and citation identity. A participant can withdraw in
one action; that clears the current evidence, and a new round requires both
participants to opt in. Hang-up, disconnect and shared relay expiry end live
access. The transcript buffered here is not a retained meeting record.

Paired local verification from `public-auth`, with the frontend branch checked out:

```sh
VIDEOMEET_LOCAL_FRONTEND_AI_CLIENT=/path/to/Video-Meet/frontend/webrtc/src/live/public-meeting-ai-client.mjs \
node --test signaling.test.js netlify-call-tickets.test.js public-call-scope.test.js \
  public-prep-gateway.test.js meeting-ai/cited-answer-composer.test.mjs
```

The paired run uses real HTTP and Socket.IO with test sessions and synthetic
lines. It does not establish WebRTC media, exercise Netlify's hosted signing,
or verify a hosted production release. This read-only Q&A cites relevant
verbatim excerpts; it does not represent vector search, audio transcription,
a saved recap, or Notes export.

Before launch, wire the live UI and cleared caption runtime, gate shared
text on this call consent, add the durable owner-authorized recap, retrieval
and Notes handoff, then verify the full hosted flow with synthetic media.
Do not reuse fictional service logins or relax private staging controls.
