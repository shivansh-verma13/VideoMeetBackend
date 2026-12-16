import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createMeetingNoteTool } from "../create-meeting-note.js";

const safeErrors = new Set([
  "AUTH_REQUIRED", "INVALID_PROPOSAL", "APPROVAL_REQUIRED", "LINK_REQUIRED", "IDEMPOTENCY_CONFLICT",
]);

// All callbacks are supplied by the host process. Tool arguments cannot set identity,
// approve drafts, select a note owner, mint delegation, or provide recap text.
export function createMeetingNoteMcp({ resolvePrincipal, loadApproved, sendToNotes }) {
  if ([resolvePrincipal, loadApproved, sendToNotes].some(value => typeof value !== "function")) {
    throw new TypeError("Trusted server adapters are required");
  }
  const tool = createMeetingNoteTool({ loadApproved, sendToNotes });
  const server = new McpServer({ name: "videomeet-meeting-note", version: "0.1.0" });
  server.registerTool("create_meeting_note", {
    description: "Save an already approved, account-linked meeting draft to Notes. This tool never approves a draft; it requires a separate verified user action.",
    inputSchema: z.strictObject({ proposalId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/) }),
    outputSchema: z.strictObject({ noteId: z.string().min(1), url: z.string().url() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async ({ proposalId }) => {
    try {
      const result = await tool({ proposalId }, await resolvePrincipal());
      const output = { noteId: result.noteId, url: result.url };
      return { structuredContent: output, content: [{ type: "text", text: JSON.stringify(output) }] };
    } catch (error) {
      const code = safeErrors.has(error?.message) ? error.message : "NOTES_UNAVAILABLE";
      return { isError: true, content: [{ type: "text", text: code }] };
    }
  });
  return server;
}

export async function runMeetingNoteStdio(adapters) {
  const server = createMeetingNoteMcp(adapters);
  await server.connect(new StdioServerTransport());
  return server;
}
