import { describe, expect, it } from "vitest";
import { createNote, getNote, listNotes, type Note } from "../src/notes/store";

// Proves the claims in tool-design-comparison.md: what the bad "save" tool
// (src/tools/bad/save.ts) lets through ends up saved but invisible, because
// its loose schema never checked the values the good tools rely on.
describe("what the bad save tool's loose schema lets through", () => {
  it("hides a note saved with a kind outside the category enum", async () => {
    const note = await createNote({
      title: "Remind Bilal about the invoice",
      body: "Remind Bilal about the invoice",
      category: "reminder" as Note["category"], // what save({ kind: "reminder" }) stores
    });

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listNotes(50, cursor);
      seen.push(...page.notes.map((n) => n.id));
      cursor = page.nextCursor;
    } while (cursor);

    // Saved, and "ok" was returned, yet list_notes never shows it.
    expect(seen).not.toContain(note.id);
  });

  it("makes an over-long note unreadable", async () => {
    const note = await createNote({
      title: "Long",
      body: "x".repeat(5000), // save has no length limit; create_note stops at 4,000
      category: "general",
    });

    // get_note reports it as not found, because the stored note breaks the schema.
    expect(await getNote(note.id)).toBeNull();
  });
});
