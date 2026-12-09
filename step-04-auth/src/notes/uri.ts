import type { NoteSummary } from "./store";

// How a note is addressed in MCP. store.ts knows KV; this file knows URIs, so
// the resource handler and the tools build the same address the same way.

// The address of a note as an MCP resource.
export function noteUri(id: string): string {
  return `note://${id}`;
}

// A pointer to a note's resource, for tool results. The client can offer to
// attach the note; the model reads the text, which already says what it is.
// Not every client shows links, so each tool still returns its text first.
export function noteLink(note: NoteSummary) {
  return {
    type: "resource_link" as const,
    uri: noteUri(note.id),
    name: note.title,
    description: `${note.category} note, created ${note.createdAt}`,
    mimeType: "text/markdown",
  };
}
