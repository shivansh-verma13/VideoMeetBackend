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
