# Invite-only relay budget: local review
The live pilot and production entry point are unchanged. This change adds a
disabled-by-default POST /videomeet/relay path when a relay policy is supplied
to the server factory. It trusts only the current VideoMeet session and the
server's invite lookup, not user-supplied identity. Config remains credential-free.

The fixture policy checks verified provider hard-cap status and remaining
transfer before issuing, keeps headroom and estimates active reservations,
limits simultaneous leases, and reuses an existing per-account lease. It
doesn't log provider errors or put credentials in a cacheable response. An
ambiguous issuance is not immediately retried. The provider must enforce the
actual byte cap: a lease reservation is not an exact measurement or a limit
on bytes an already-issued lease can send.

The optional Mongo ledger uses one atomic update per budget with Mongo server
time and majority writes. Independent server instances share the same cap.
Reservations survive app restarts; credentials are never stored in Mongo.
If a provider response is lost, the reservation is held for the maximum
credential lifetime plus the bounded issuance window; a restarted instance
will not hand out a duplicate credential during that window.

Do not pass a real provider adapter to the server until the exact account's
no-overage policy is verified. Before any hosted trial, enforce the bounded
issuance window, connect expiry and revocation to the provider, enforce beta access in signaling too,
and wire the frontend to request a lease at call preparation and handle
quota and capacity messages. Rehearse the disabled fallback without exposing
the staging credentials or returning the shared pilot config.
