import type { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "../auth/identity";
import { z } from "zod";
import { deleteNote, getNote, type Note, NoteId } from "../notes/store";
import { storageError, toolError } from "./errors";

const DeleteNoteInput = z.object({ id: NoteId });

const DeleteNoteOutput = z.object({
  id: NoteId,
  title: z.string().describe("The title of the note that was deleted."),
  deleted: z.literal(true),
});

export function registerDeleteNote(server: McpServer, owner: Identity, onNotesChanged?: () => void): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its ID. It cannot be undone. Use this only when the user asks to delete or remove a specific note; call list_notes first if you need its ID.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      annotations: {
        readOnlyHint: false,
        // Tells the host to ask the user before it runs.
        destructiveHint: true,
        // Deleting the same note twice leaves the same result: it is gone.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      // Read first, so the reply can name what was deleted and a wrong ID
      // gets a clear error instead of a silent success.
      let note: Note | null;
      try {
        note = await getNote(owner, id);
      } catch (error) {
        return storageError("delete_note", error, "Nothing was deleted. Try again in a moment.");
      }
      if (note === null) {
        return toolError(
          `No note has the ID ${id}, so nothing was deleted. It may already be gone, or the ID may be mistyped. Call list_notes to check.`,
        );
      }

      try {
        await deleteNote(owner, id);
      } catch (error) {
        // Deleting is idempotent, so a retry is safe even if this one landed.
        return storageError("delete_note", error, `The note "${note.title}" may not have been deleted. It is safe to call delete_note again with the same ID.`);
      }
      // Only after the delete landed: that note:// resource is gone.
      onNotesChanged?.();
      const output = { id, title: note.title, deleted: true as const };
      return {
        content: [{ type: "text", text: `Deleted the note "${note.title}" (ID ${id}).` }],
        structuredContent: output,
      };
    },
  );
}
