# Isolated fictional Notes sender rehearsal

This directory is self-contained below the existing Render root `public-auth`.
Use Node 24, build `npm ci`, and use explicit start command
`node release/private-notes-rehearsal/launch.mjs` only for the authorized,
short-lived private rehearsal on the pinned VideoMeet Render service. The
normal application and its existing private AI launcher do not import this
directory. No production or live speech paths are registered.

The parent process forwards only named provider identity, port, and Notes
rehearsal inputs to an isolated child; original service configuration is
left in place and never enumerated or forwarded. The sender separately
enforces exact provider service, host, Notes receiver service and origin, and
a common absolute expiry no more than six hours away. Approved fictional
data only. Pair with the separately reviewed Notes receiver deployment.
Without the explicit enablement plus matching configuration the sender
does not start. Restore the original command to end the rehearsal.

Local tests use mock or paired loopback services and generated in-memory
credentials; they do not connect to Render or Atlas.
