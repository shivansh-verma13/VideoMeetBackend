import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMeetingNoteMcp } from "./server.mjs";

// This fixture exposes no persistent writer, remote address or minting capability
// to either the browser or the MCP client. Link consent is an operator-selected
// fixture, independently specified from the VideoMeet preview approval.
export function createFictionalWorkspaceExport({ ownerId, notesId, consentConfirmed,
  createMeetingNoteReceiver, createMeetingDelegation }) {
  if (!ownerId || !notesId || ownerId === notesId) throw new Error("FIXTURE_IDENTITIES_REQUIRED");
  const receipts = new Map();
  const proof = Symbol("fixture Notes link consent");
  const session = Symbol("fixture verified VideoMeet session");
  let linkReceipt, linked = false, consentAvailable = consentConfirmed === true;
  let approved = null, inFlight = false;
  const loadApproved = async (id, proposalId) =>
    id === ownerId && approved?.proposalId === proposalId ? approved : null;
  const delegation = createMeetingDelegation({
    signingKey: randomBytes(32),
    linkStore: {
      replace: async row => { linkReceipt = row; },
      get: async subject => subject === linkReceipt?.subject ? linkReceipt : null,
      revokeIfOwned: async (subject, owner) => {
        if (subject !== linkReceipt?.subject || owner !== linkReceipt?.ownerId) return false;
        linkReceipt = null;
        return true;
      },
    },
    consumeConsent: async value => {
      if (!consentAvailable || value !== proof) return null;
      consentAvailable = false;
      return { videoUserId: ownerId, notesOwnerId: notesId, scope: "notes:meeting:create" };
    },
    resolveVideoSession: async value => value === session ? { userId: ownerId } : null,
    resolveNotesSession: async () => null,
    readApproved: loadApproved,
  });
  const receive = createMeetingNoteReceiver({
    notesOrigin: "https://notes.example.test", authorize: delegation.authorize,
    createOnce: async ({ ownerId: receiverOwner, key, digest, draft }) => {
      if (receiverOwner !== notesId) throw new Error("AUTH_REQUIRED");
      const existing = receipts.get(key);
      if (existing && existing.digest !== digest) throw new Error("IDEMPOTENCY_CONFLICT");
      if (existing) return existing;
      const note = { id: "fixture-note-" + (receipts.size + 1), digest, draft };
      receipts.set(key, note);
      return note;
    },
  });
  async function exportApproved({ userId, proposal }) {
    if (userId !== ownerId || !proposal || inFlight) throw new Error("APPROVAL_REQUIRED");
    inFlight = true;
    let server, client;
    try {
      if (!linked && consentAvailable) {
        await delegation.link(proof);
        linked = true;
      }
      // Only the server's serialized/revalidated approval handler reaches this adapter.
      approved = { ...structuredClone(proposal), userId, status: "approved" };
      server = createMeetingNoteMcp({
        resolvePrincipal: () => ({ userId }), loadApproved,
        sendToNotes: async (payload, { idempotencyKey }) => {
          const token = await delegation.issue(session, payload.proposalId);
          return receive(payload, { delegation: token, idempotencyKey });
        },
      });
      client = new Client({ name: "videomeet-signed-in-notes-rehearsal", version: "0.1.0" });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const mcp = await client.callTool({
        name: "create_meeting_note", arguments: { proposalId: approved.proposalId },
      });
      if (mcp.isError || !mcp.structuredContent) throw new Error("FIXTURE_EXPORT_REFUSED");
      return { ...mcp.structuredContent, mode: "fictional", saved: false, fixtureReceipt: true };
    } finally {
      approved = null;
      await Promise.allSettled([client?.close(), server?.close()]);
      inFlight = false;
    }
  }
  return {
    exportApproved,
    fixtureNotes: () => [...receipts.values()].map(row => structuredClone(row)),
  };
}
