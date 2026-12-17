# Baton public call pilot: local candidate, remain off

Baton documents a one-organization Free plan at zero cost with no card, 20
concurrent relayed sessions, and 100 GB monthly; it pauses relay at the data cap.
Global routing offers Mumbai, but region pinning is paid. The advertised rotation
procedure ends calls using the old secret after propagation, about 15 minutes.
Its framework docs state active relays end on credential expiry. That is not a
recorded test on our project. No public terms page clearly confirmed a
publicly accessible portfolio. Do not infer permission from signup or a tester.

- https://www.getbaton.io/docs/limits
- https://www.getbaton.io/docs/credentials
- https://www.getbaton.io/docs/frameworks

No documented machine-readable usage API was found; usage is visible in the
dashboard. The adapter therefore cannot start on an assumed 100 GB: require a
server-only fresh operator observation from the same public project/organization:
`{project, plan:"FREE", limitBytes:100000000000, usedBytes, observedAt}`,
where observedAt is the actual UTC epoch milliseconds of the observation. The
observation expires after 15 minutes, and there must be at least five minutes
left to issue with the current safety settings. Expiry is clipped to the observation
window. This is a conservative manual window for a controlled pilot, not an
always-on deployment or live metering. A missing, stale, foreign-project, non-Free
or malformed reading fails closed. The relay's actual hard cap is still essential.

The default auth-only entry point never constructs this adapter and rejects
pilot secret or enable settings. If all release gates later pass, a separate
review must pin the corresponding public-call frontend bundle before using
`node release/start-public-call-pilot.js` from the `public-auth/` package.
The account backend, protected signup, and sample portfolio remain independent.
Startup errors or depleted/stale snapshots leave the pilot unavailable.

Internal pilot settings (not for auth-only signup or the public Pages portfolio):
`VIDEOMEET_PUBLIC_RELAY_PROVIDER=baton`, `VIDEOMEET_PUBLIC_RELAY_FREE_ISOLATED=true`,
`VIDEOMEET_PUBLIC_RELAY_BATON_APPROVED_PUBLIC_NOCARD=true`,
`VIDEOMEET_PUBLIC_RELAY_ACTIVE_CUTOFF_VERIFIED=true`,
`VIDEOMEET_PUBLIC_RELAY_BATON_PROJECT`, `VIDEOMEET_PUBLIC_RELAY_BATON_SECRET`,
and `VIDEOMEET_PUBLIC_RELAY_BATON_SNAPSHOT`. The three boolean assertions are not
evidence: never set them until verified. Never use the private Metered key or load
private relay settings into this service.

Before enabling: if approved, verify no-card plan, independent project and public
portfolio use permission, then test genuine two-device connectivity and observe
provider-side expiry stopping or rotating a controlled active synthetic relay.
Do not try to consume 100 GB to test the cap; verify vendor behavior independently
or use a sanctioned small-cap test project if offered. Verify scope, refresh and
revocation; validate no-charge status before letting outside users call. Keep real
public calling off until these pass. Signup and the sample guide remain separate.

## Separate provider-capped review mode (off by default)

The existing fifteen-minute dashboard observation mode is unchanged. A new,
explicit `VIDEOMEET_PUBLIC_RELAY_BATON_MODE=provider-capped` mode removes that
operating-window requirement by relying on the verified provider-side data
cap, not by assuming a remaining byte balance. Do not set a snapshot together
with this mode. It does not change the existing launcher default, consent,
short credential TTL, dedicated project scope, public-only durable two-seat
ledger, direct WSS proof, shared call deadline or account startup fallback.
It never offers direct/STUN-only media when the relay fails.

Only use public pilot mode after confirming the intended dedicated project
and terms permit public portfolio calls, its account is on the no-card FREE
plan with verified hard cutoff and no paid fallback or automatic upgrade,
and the relay cutoff behavior is accepted. Public-use permission and this
account's current billing settings are not established by vendor marketing.
The caller cannot retrieve any active monthly usage estimate from this mode.

Set `VIDEOMEET_PUBLIC_RELAY_BATON_NO_CHARGE_HARD_CAP_VERIFIED=true` only after
that independent check. Set `VIDEOMEET_PUBLIC_RELAY_BATON_VERIFIED_UNTIL` to the
verified operating review deadline (exact UTC ISO time, at most 31 days),
and the previous isolated/no-card/public-use and active-stop requirements
still apply. The local adapter stops minting before leaving the verified
window and clips new credentials to the deadline. Changing the plan or
adding billing immediately invalidates the operator's approval; switch off
calling before changing either. No full-quota test is needed or permitted.
Retain existing account-only startup to roll back.

Baton's published limits say $0/no card, 100 GB per Free organization and
that the relay pauses at the limit, resetting monthly. No machine-readable
usage API is documented. Therefore this mode offers access without opening a
manually supervised 15-minute window, but only while the account is verified,
the relay is healthy and has capacity, and the provider has not paused it. It
is not a 24/7 SLA or a guaranteed free data allowance under a different plan.
https://www.getbaton.io/docs/limits

Verification: Run the normal signer, account startup, and signed ingress
tests; then additionally run `VIDEOMEET_TEST_PROVIDER_CAPPED=1 node --test
netlify-call-tickets.test.js` from this package (fictional local-only).
