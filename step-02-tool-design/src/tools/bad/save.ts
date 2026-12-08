import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote, type Note } from "../../notes/store";

// ⚠️ A DELIBERATELY BAD version of create_note, kept only for comparison
// (see tool-design-comparison.md). It is NOT registered in server.ts, so it
// never reaches Claude or ChatGPT. Every flaw below is on purpose:
//
// - a vague name ("save" what? a file, a setting, a memory?)
// - no title, no description and no parameter descriptions
// - a loose schema: any string of any length, a free-text "kind", no limits
// - no annotations, so the host has to assume the worst
// - no outputSchema, and a bare "ok" with no ID for the model to follow up on
// - errors are thrown instead of returned as a recoverable message

export function registerBadSave(server: McpServer): void {
  server.registerTool(
    "save",
    {
      inputSchema: z.object({
        text: z.string(),
        kind: z.string().optional(),
      }),
    },
    async ({ text, kind }) => {
      if (text.length === 0) throw new Error("bad input");

      await createNote({
        // No title field, so the first 40 characters stand in for one.
        title: text.slice(0, 40),
        body: text,
        // The cast hides the bug instead of catching it: a kind such as
        // "reminder" is saved, but list_notes skips any note whose category
        // isn't in the enum, so the note silently disappears from the list.
        category: (kind ?? "general") as Note["category"],
      });

      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
