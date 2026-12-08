import { env } from "cloudflare:workers";
import { z } from "zod";

// One place for the note's shape, its KV layout and every KV call, so the
// tools never touch KV directly. In step 4 the keys gain the user's ID here.

// The `error` messages below are what the model reads when a call breaks the
// schema (the SDK returns them as an isError result, field by field). Each
// one says what a valid value looks like, so the model can fix the call and
// retry instead of guessing.

const CATEGORIES = ["customer", "supplier", "product", "order", "general"] as const;

export const NoteCategory = z
  .enum(CATEGORIES, { error: `category must be one of: ${CATEGORIES.join(", ")}. Use general if none fits.` })
  .describe(
    "What the note is about: a customer, a supplier, a product, an order, or general for anything else.",
  );

export const NoteId = z
  .uuid({
    error: "id must be a note ID: a UUID such as 3f2b8c1e-9a4d-4e6f-b1c2-7d8e9f0a1b2c. Call list_notes to find the ID.",
  })
  .describe("The note's ID, a UUID returned by create_note or list_notes.");

export const NoteTitle = z
  .string({ error: "title is required: a short title of 1 to 120 characters." })
  .trim()
  .min(1, { error: "title can't be empty: give a short title of 1 to 120 characters." })
  .max(120, { error: "title is too long: shorten it to 120 characters or fewer, and put the detail in body." })
  .describe("A short title for the note, up to 120 characters, for example \"Call back Al-Noor Traders\".");

export const NoteBody = z
  .string({ error: "body is required: the note's text, 1 to 4,000 characters." })
  .trim()
  .min(1, { error: "body can't be empty: give the note's text, 1 to 4,000 characters." })
  .max(4000, { error: "body is too long: shorten it to 4,000 characters or fewer, or split it into several notes." })
  .describe("The full text of the note, up to 4,000 characters.");

const CreatedAt = z.iso.datetime().describe("When the note was created, as an ISO 8601 UTC timestamp.");

export const NoteSummary = z.object({
  id: NoteId,
  title: NoteTitle,
  category: NoteCategory,
  createdAt: CreatedAt,
});
export type NoteSummary = z.infer<typeof NoteSummary>;

export const Note = NoteSummary.extend({ body: NoteBody });
export type Note = z.infer<typeof Note>;

const PREFIX = "note:";

function keyFor(id: string): string {
  return `${PREFIX}${id}`;
}

export async function createNote(input: Pick<Note, "title" | "body" | "category">): Promise<Note> {
  const note: Note = {
    id: crypto.randomUUID(),
    title: input.title,
    body: input.body,
    category: input.category,
    createdAt: new Date().toISOString(),
  };
  const summary: NoteSummary = {
    id: note.id,
    title: note.title,
    category: note.category,
    createdAt: note.createdAt,
  };
  // The summary goes in the key's metadata (max 1,024 bytes), so list_notes
  // can show titles from one list() call instead of one get() per note.
  await env.NOTES.put(keyFor(note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

export async function getNote(id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(keyFor(id), "json");
  if (raw === null) return null;
  // Parse what comes back: KV holds whatever was written, so check it.
  const parsed = Note.safeParse(raw);
  if (!parsed.success) {
    // The tool reports it as not found; the log tells you the data is bad.
    console.error(JSON.stringify({ event: "corrupt_note", id }));
    return null;
  }
  return parsed.data;
}

export async function listNotes(
  limit: number,
  cursor: string | undefined,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await env.NOTES.list<NoteSummary>({ prefix: PREFIX, limit, cursor });
  const notes = page.keys
    .map((key) => NoteSummary.safeParse(key.metadata))
    .filter((result) => result.success)
    .map((result) => result.data);
  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}

export async function deleteNote(id: string): Promise<void> {
  await env.NOTES.delete(keyFor(id));
}
