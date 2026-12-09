import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";
import { registerWhoami } from "./tools/whoami";

export type ServerOptions = {
  // Called after a note is created or deleted, so the handler can tell
  // listening clients that the resource list changed. Passed in rather than
  // imported, so the tools never depend on the handler.
  onNotesChanged?: () => void;
};

// The factory the handler calls on every request. It must build a new server
// each time: a server created at module level would be shared by every
// concurrent request in the isolate. The notes themselves live in Workers KV,
// never in this process's memory.
export function createServer(options: ServerOptions = {}): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "1.0.0",
  });

  // Tools: the model decides when to call them.
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, options.onNotesChanged);
  registerDeleteNote(server, options.onNotesChanged);
  registerWhoami(server);

  // Resources: the app or the user decides what to attach.
  registerNoteResources(server);

  // Prompts: the user picks one to start a task.
  registerSummarizeNotes(server);

  return server;
}
