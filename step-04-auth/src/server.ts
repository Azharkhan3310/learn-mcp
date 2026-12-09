import { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "./auth/identity";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";
import { registerWhoami } from "./tools/whoami";

export type ServerOptions = {
  // Who is calling, for this request only: the user and company from the
  // verified token, the role from the database. Every tool, resource and
  // completion is scoped to it.
  identity: Identity;
  // Called after a note is created or deleted, so the handler can tell
  // listening clients that the resource list changed. Passed in rather than
  // imported, so the tools never depend on the handler.
  onNotesChanged?: () => void;
};

// The factory the handler calls on every request. It must build a new server
// each time: a server created at module level would be shared by every
// concurrent request in the isolate, and so would its identity. The notes
// themselves live in Workers KV, never in this process's memory.
export function createServer(options: ServerOptions): McpServer {
  const { identity, onNotesChanged } = options;
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  // Tools: the model decides when to call them.
  registerListNotes(server, identity);
  registerGetNote(server, identity);
  registerCreateNote(server, identity, onNotesChanged);
  registerDeleteNote(server, identity, onNotesChanged);
  registerWhoami(server, identity);
  registerListCompanyMembers(server, identity);

  // Resources: the app or the user decides what to attach.
  registerNoteResources(server, identity);

  // Prompts: the user picks one to start a task.
  registerSummarizeNotes(server);

  return server;
}
