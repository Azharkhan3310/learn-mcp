import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import type { Identity } from "../auth/identity";
import { getNote, listNotes, type Note, NoteId } from "../notes/store";
import { noteUri } from "../notes/uri";

// Each note is also a resource at note://{id}. A tool is something the model
// decides to call; a resource is data the app or the user decides to attach.
// The same KV store sits behind both, so nothing is duplicated. Like the
// tools, the resources only ever see the caller's own notes (`owner`).

// The SDK calls the list callback once per resources/list and does not
// paginate it, so the callback caps the list itself. 100 notes keeps the
// response small; the tools (list_notes with a cursor) still reach the rest.
const LIST_LIMIT = 100;

function toMarkdown(note: Note): string {
  return `# ${note.title}\n\nCategory: ${note.category} · Created: ${note.createdAt}\n\n${note.body}\n`;
}

// A KV outage is not a missing note: log the details for you, and give the
// client a plain internal error (-32603) with no stack trace or KV message.
function storageFailure(event: string, error: unknown): ProtocolError {
  console.error(JSON.stringify({ resource: "note", event, message: String(error) }));
  return new ProtocolError(ProtocolErrorCode.InternalError, "The note storage didn't respond. Try again in a moment.");
}

export function registerNoteResources(server: McpServer, owner: Identity): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        try {
          const { notes } = await listNotes(owner, LIST_LIMIT, undefined);
          return {
            resources: notes.map((n) => ({
              uri: noteUri(n.id),
              name: n.title,
              title: n.title,
              description: `${n.category} note, created ${n.createdAt}`,
              mimeType: "text/markdown",
            })),
          };
        } catch (error) {
          throw storageFailure("list_failed", error);
        }
      },
      // Lets clients autocomplete the id in note://{id} while the user types.
      complete: {
        id: async (value) => {
          try {
            const { notes } = await listNotes(owner, LIST_LIMIT, undefined);
            return notes.map((n) => n.id).filter((id) => id.startsWith(value));
          } catch (error) {
            // Suggestions are only a convenience: with storage down, offer
            // none rather than fail the user's typing or leak KV's message.
            console.error(JSON.stringify({ resource: "note", event: "complete_failed", message: String(error) }));
            return [];
          }
        },
      },
    }),
    {
      title: "Note",
      description:
        "One saved note: its title, category, creation time and full text, as markdown. Attach it to give the conversation that note's context. A note created in the last minute may not be listed yet.",
      mimeType: "text/markdown",
      // Notes are per-user, so no shared cache may ever hold them (one
      // user's note served to another), and a deleted note must not be
      // served from a cache.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, variables) => {
      // The template matched, but the id may still be anything: check it
      // before it reaches KV. A bad id is simply a resource that doesn't exist.
      const parsed = NoteId.safeParse(variables.id);
      if (!parsed.success) throw new ResourceNotFoundError(uri.href);

      let note: Note | null;
      try {
        note = await getNote(owner, parsed.data);
      } catch (error) {
        throw storageFailure("read_failed", error);
      }
      // The spec forbids an empty contents array for a missing resource.
      if (note === null) throw new ResourceNotFoundError(uri.href);

      return {
        contents: [{ uri: noteUri(note.id), mimeType: "text/markdown", text: toMarkdown(note) }],
      };
    },
  );
}
