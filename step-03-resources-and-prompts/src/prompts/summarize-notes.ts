import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { NoteCategory } from "../notes/store";

// A prompt is picked by the user (often from a slash menu), not by the model.
// It only builds messages: it reads no data and changes nothing. Rather than
// pasting every note into the message, which would go stale and could swamp
// the context, it tells the model how to fetch the notes with the tools.

// Prompt arguments arrive as strings, which the category enum accepts as is.
// It is called category, not tag, because that is the field notes have.
// A client's form may send an empty field ("") when the user leaves the
// optional category blank, so blank means "not given", not a bad category.
const SummarizeNotesArgs = z.object({
  category: z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    NoteCategory.optional(),
  ),
});

function instructions(category: z.infer<typeof NoteCategory> | undefined): string {
  const scope = category ? `only my ${category} notes` : "all my notes";
  const filter = category
    ? `Keep only the notes whose category is ${category}; skip the rest without reading them.`
    : "Include every note.";
  return [
    `Summarize ${scope}.`,
    "",
    "1. Call list_notes, and keep calling it with nextCursor until it returns no nextCursor, so you see every note.",
    `2. ${filter}`,
    "3. Read each note's full text with get_note. If I have attached a note as a note://{id} resource, use that text instead of fetching it again.",
    "4. Write the summary grouped by category: the key points, then any follow-ups or action items with who or what they concern. Name the note each point comes from by its title.",
    "",
    "If there are no matching notes, say so plainly and suggest create_note. Don't invent notes or details that aren't in the notes.",
  ].join("\n");
}

export function registerSummarizeNotes(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarize the saved notes, optionally only one category (customer, supplier, product, order or general), into key points and follow-ups.",
      argsSchema: SummarizeNotesArgs,
    },
    ({ category }) => ({
      description: category ? `Summarize the ${category} notes` : "Summarize all notes",
      messages: [{ role: "user", content: { type: "text", text: instructions(category) } }],
    }),
  );
}
