import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Identity } from "../auth/identity";

// One place for the note's shape, its KV layout and every KV call, so the
// tools never touch KV directly.
//
// Every key starts with the owner's company and user:
//   org:<orgId>:user:<userId>:note:<noteId>
// Each function takes the owner and builds the key itself, so a note can only
// be read, listed or deleted under the caller's own prefix. The owner always
// comes from the verified identity, never from a tool argument.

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

export type NoteOwner = Pick<Identity, "orgId" | "userId">;

// A key segment must not contain ":", or one owner's prefix could reach into
// another's (a user ID of "u1:note:x" would). Our IDs never do; if one ever
// did, refuse rather than build an ambiguous key.
function segment(value: string): string {
  if (value === "" || value.includes(":")) throw new Error("Invalid ID for a storage key");
  return value;
}

export function notesPrefix(owner: NoteOwner): string {
  return `org:${segment(owner.orgId)}:user:${segment(owner.userId)}:note:`;
}

function keyFor(owner: NoteOwner, id: string): string {
  return `${notesPrefix(owner)}${segment(id)}`;
}

export async function createNote(owner: NoteOwner, input: Pick<Note, "title" | "body" | "category">): Promise<Note> {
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
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata: summary });
  return note;
}

// Another user's note is simply not found: it lives under a different
// prefix, so the caller can't even learn that it exists.
export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(keyFor(owner, id), "json");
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
  owner: NoteOwner,
  limit: number,
  cursor: string | undefined,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  // Only this owner's prefix. A cursor from another user's listing can't
  // widen it: KV applies the prefix to every page.
  const page = await env.NOTES.list<NoteSummary>({ prefix: notesPrefix(owner), limit, cursor });
  const notes = page.keys
    .map((key) => NoteSummary.safeParse(key.metadata))
    .filter((result) => result.success)
    .map((result) => result.data);
  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}

export async function deleteNote(owner: NoteOwner, id: string): Promise<void> {
  await env.NOTES.delete(keyFor(owner, id));
}
