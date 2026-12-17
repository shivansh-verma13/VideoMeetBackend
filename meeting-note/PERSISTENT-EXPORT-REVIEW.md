# Persistent VideoMeet approval rehearsal

The SQLite adapter is intentionally unmounted. It accepts only canonical
`fictional-review` evidence from a server-owned reader; it does not mint a Notes
proof, contact Notes, or write a note. It has no browser input or service secret.

1. A signed-in owner would review the exact retained recap and separately approve
   that recap. The approval records owner, room, consent epoch, revision, expiry
   and a digest of the canonical title, body and citation IDs. No text is stored
   in the approval database. One exact recap revision has one stable proposal
   identity for idempotence across restarts and repeated approval.
2. A separate export opt-in is required. Approval alone never authorizes export.
   Later access re-reads the current recap and validates its digest and every
   cited segment. Participant withdrawal, changed content, expiry, or explicit
   export revocation fails closed. Revocation is terminal for that review record;
   it does not delete a note already independently saved in Notes.
3. A real Notes app would still show the target Notes account and require an
   independent, explicit confirmation in that app; its separate authenticated
   session and durable owner-scoped receipt remain the authority for saving.

The combined VideoMeet speech routes expose only fictional loopback scopes.
The Notes review candidate already revalidates an injected approval reader at
handoff creation, preview and confirm (and writes idempotently). Before any real
connection, VideoMeet needs a production-authoritative exact retained-recap
reader and an authenticated service-to-service channel with separate policy and
credentials. No real export or hosted end-to-end test is implied. The local
SQLite proof is evidence for the persistence contract, not the deployment
database choice. An export already in flight at the Notes writer is not
transactionally revocable across services.
