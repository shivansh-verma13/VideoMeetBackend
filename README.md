# VideoMeet signaling server

Install dependencies from the lockfile before starting the server.

```sh
npm ci
npm test
node index.js
```

Hosting build commands should run `npm ci --omit=dev`; do not reuse an
older checkout's dependencies. Socket.IO is pinned to the same release as
the VideoMeet browser client. Transport signaling is separate from the
browser's WebRTC media; a successful socket connection does not prove
that a remote participant is receiving audio or video.
