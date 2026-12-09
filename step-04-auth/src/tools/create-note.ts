import type { McpServer } from "@modelcontextprotocol/server";
import type { Identity } from "../auth/identity";
import { z } from "zod";
import { createNote, Note, NoteBody, NoteCategory, NoteTitle } from "../notes/store";
import { noteLink } from "../notes/uri";
import { storageError } from "./errors";

const CreateNoteInput = z.object({
  title: NoteTitle,
  body: NoteBody,
  category: NoteCategory,
});

export function registerCreateNote(server: McpServer, owner: Identity, onNotesChanged?: () => void): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note with a title, text and category, and return it with its new ID. Use this when the user asks to write down, save or remember something. It always adds a new note and never changes an existing one.",
      inputSchema: CreateNoteInput,
      outputSchema: Note,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        // Calling it twice saves two notes, so a retry is not safe.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      let note: Note;
      try {
        note = await createNote(owner, input);
      } catch (error) {
        // The write may or may not have landed, and create_note isn't
        // idempotent, so a blind retry could save the note twice.
        return storageError(
          "create_note",
          error,
          "The note may or may not have been saved. Call list_notes and look for its title before trying again, so it isn't saved twice.",
        );
      }
      // Only after the write landed: a new note:// resource now exists.
      onNotesChanged?.();
      return {
        content: [{ type: "text", text: `Saved the note "${note.title}" with ID ${note.id}.` }, noteLink(note)],
        structuredContent: note,
      };
    },
  );
}
