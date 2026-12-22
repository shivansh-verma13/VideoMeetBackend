# Call links: server API and socket contract

Server-created 1:1 call links. Code: `call-rooms.js` (registry) and `signaling.js` (socket events).
State is in memory in the signalling process. A restart drops every link (fails closed).

## Rules

- A link ID (`callId`) is 22 base64url chars (128 random bits). The registry stores only `sha256(callId)`.
  Never log a link ID.
- Links last 2 hours. A host can have at most 3 active links, may create 20 per hour, and the server
  holds at most 200 links.
- The creator holds the host seat. The first other signed-in account to join takes the guest seat, and
  both seats are then locked to those two accounts. Rejoining with the same account reuses its seat.
- Each seat has at most one socket. Another tab of the same account gets `busy`.
- The guest dials and the host answers (the UI shows the existing Answer step as "Admit").
- Every "no" for a link (unknown, malformed, expired, revoked, full, not signed in, not eligible) is the
  same `unavailable`, so a stranger cannot tell whether a link exists.
- Presence (`roompeer`) goes only to the other seat-holder.

## Socket events (only when `registerCallSignaling` gets `rooms`)

| Direction | Event | Payload | Reply / notes |
|---|---|---|---|
| C→S | `joinroom` | `{callId, resume?}` | ack `{ok:true, role:"host"\|"guest", expiresAt, peer:null\|{name, present}, resume}` or `{ok:false, reason:"unavailable"\|"busy"}` |
| S→C | `roompeer` | `{callId, name, present}` | To the other seat only, when it joins (`true`) or leaves (`false`) |
| S→C | `roomclosed` | `{callId, reason:"ended"\|"expired"\|"replaced"}` | The socket is no longer in the room. Any call between the seats has ended (`callended` is also sent) |
| C→S | `calluser` | `{callId:<attempt id>, room:<link id>, signalData}` | ack `{ok:true, expiresAt}` or `{ok:false, reason:"unavailable"\|"peer_absent"\|"busy"\|"host_answers"}`. `userToCall` and `name` are ignored |
| S→C | `calluser` (to host) | `{callId, signal, from, name, expiresAt, room}` | `name` is the guest's account name, not client text |
| C→S / S→C | `answercall`, `callaccepted`, `endcall`, `callended` | unchanged | `callaccepted` always carries `expiresAt` in room calls |

- `peer` is `null` for a host whose link nobody has claimed yet.
- `peer_absent` means the other seat has no socket right now. Wait for `roompeer {present:true}`.
- `host_answers` means the host tried to dial. Only the guest dials.
- `busy` from `calluser` means one of the two sockets is already in a call (calls are 1:1).
- `resume`: keep the token from the last successful `joinroom` ack in `sessionStorage` (per tab), keyed by
  the link ID. Send it on rejoin after a reconnect. If it matches, the new socket takes the seat from the
  old socket even before the server has noticed the old one is gone. The old socket gets
  `roomclosed {reason:"replaced"}`; treat that as final for that socket. Without a valid token, a seat
  whose socket is still connected answers `busy`. Tokens change on every successful join.
- A socket that fails 10 `joinroom` calls is disconnected.
- One socket joins at most one link. Joining a different link on the same socket is `unavailable`.
- Sockets that joined a link cannot use or receive the legacy `calluser {userToCall}`. The legacy
  socket-ID path still works for sockets that never joined a link ("My call ID" panel).
- The call deadline is `min(link expiry, shared deadline)`. On link expiry both sockets get
  `callended {reason:"expired"}` (if in a call) and `roomclosed {reason:"expired"}`.
- When the host closes the link, an answered call ends as a deliberate hang-up (so keep and recap can
  persist), and both sockets get `roomclosed {reason:"ended"}`.

## Server API for integration (BE-4)

```js
import { createCallRooms } from "./call-rooms.js";
const rooms = createCallRooms({ now, attempt: (key, at, windowMs, limit) => users.attempt(key, at, windowMs, limit) });
const signaling = registerCallSignaling(io, { ...existing, rooms /*, userOf */ });
// userOf defaults to socket => ({id: socket.data.userId, username: socket.data.username}).
// Set socket.data.username in io.use, or the names in roompeer/calluser are "".

// POST /videomeet/calls (same-origin strict, session, canSignal):
const result = await rooms.create({ id: user.id, username: user.username });
// {status:201, callId, expiresAt} | {status:429, code:"TRY_AGAIN_LATER"} | {status:503, code:"calls_unavailable"}

// DELETE /videomeet/calls/:callId
res.sendStatus(signaling.closeRoom(req.params.callId, user.id) ? 204 : 404);

// On shutdown: signaling.dispose()  (clears link-expiry timers; they are unref'd anyway)
```

`onCallAccepted` / `onCallClosed` receive the call object. Room calls add `room` (hashed key),
`hostUserId` and `guestUserId`; use `hostUserId` as the owner in `public-call-scope.mjs`.
