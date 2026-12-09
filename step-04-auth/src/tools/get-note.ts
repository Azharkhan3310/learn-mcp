import type { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "../auth/identity";
import { z } from "zod";
import { getNote, Note, NoteId } from "../notes/store";
import { noteLink } from "../notes/uri";
import { storageError, toolError } from "./errors";

const GetNoteInput = z.object({ id: NoteId });

export function registerGetNote(server: McpServer, owner: Identity): void {
  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Read one note in full, including its text, by its ID. Use this when you already have the note's ID; if you don't, call list_notes first to find it.",
      inputSchema: GetNoteInput,
      outputSchema: Note,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      let note: Note | null;
      try {
        note = await getNote(owner, id);
      } catch (error) {
        return storageError("get_note", error, "Try again in a moment.");
      }

      if (note === null) {
        return toolError(
          `No note has the ID ${id}. It may have been deleted, or the ID may be mistyped. Call list_notes to find the right ID. A note created in the last minute may not be readable yet.`,
        );
      }

      return {
        content: [{ type: "text", text: `${note.title} (${note.category}, ${note.createdAt})\n\n${note.body}` }, noteLink(note)],
        structuredContent: note,
      };
    },
  );
}
