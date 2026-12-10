import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "../auth/identity";
import { listNotes, NoteSummary } from "../notes/store";
import { storageError } from "./errors";

const ListNotesInput = z.object({
  limit: z
    .number({ error: "limit must be a whole number from 1 to 50." })
    .int({ error: "limit must be a whole number from 1 to 50." })
    .min(1, { error: "limit must be at least 1." })
    .max(50, { error: "limit can be at most 50. Use nextCursor to get more notes, a page at a time." })
    .default(20)
    .describe("How many notes to return in this page, from 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1, { error: "cursor can't be empty: leave it out for the first page." })
    .max(2048, { error: "cursor isn't valid: pass back the nextCursor exactly as list_notes returned it." })
    .optional()
    .describe("The nextCursor from a previous list_notes call, to get the next page. Leave it out for the first page."),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummary).describe("The notes in this page: ID, title, category and creation time, without the body."),
  nextCursor: z
    .string()
    .optional()
    .describe("Present when there are more notes. Pass it back as cursor to get the next page."),
});

export function registerListNotes(server: McpServer, owner: Identity): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the signed-in user's own notes, a page at a time, with each note's ID, title, category and creation time but not its text. Use this to see what notes exist or to find a note's ID; use get_note to read one note in full. A note created in the last minute may not appear yet.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }) => {
      let output: z.infer<typeof ListNotesOutput>;
      try {
        output = await listNotes(owner, limit, cursor);
      } catch (error) {
        // KV rejects a cursor it didn't issue or that has expired, and the
        // model can't tell that apart from an outage, so offer both ways out.
        return storageError(
          "list_notes",
          error,
          cursor
            ? "If you passed a cursor, it may be invalid or expired: call list_notes without cursor to start again from the first page. Otherwise try again in a moment."
            : "Try again in a moment.",
        );
      }

      const lines = output.notes.map((n) => `- ${n.title} (${n.category}), id ${n.id}`);
      const more = output.nextCursor ? "\nMore notes are available: call list_notes again with the nextCursor." : "";
      let text: string;
      if (output.notes.length > 0) {
        text = `${output.notes.length} note(s):\n${lines.join("\n")}${more}`;
      } else if (cursor) {
        // Not an error: the list ended. Saying "no notes" here would be wrong.
        text = "There are no more notes after this cursor. Call list_notes without cursor to start from the first page.";
      } else {
        text = "There are no notes yet. Use create_note to add one.";
      }

      return {
        content: [{ type: "text", text }],
        structuredContent: output,
      };
    },
  );
}
