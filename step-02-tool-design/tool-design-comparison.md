# Tool design: `save` (bad) vs `create_note` (good)

Both tools do the same job: they save a note to Workers KV. The bad one is in [src/tools/bad/save.ts](src/tools/bad/save.ts) and is **not registered**, so it never reaches a client. The good one is [src/tools/create-note.ts](src/tools/create-note.ts).

## What the model actually sees

The model never reads your code. It decides from the tool list alone.

**Bad:**

```json
{
  "name": "save",
  "inputSchema": {
    "type": "object",
    "properties": { "text": { "type": "string" }, "kind": { "type": "string" } },
    "required": ["text"]
  }
}
```

**Good:**

```json
{
  "name": "create_note",
  "title": "Create a note",
  "description": "Save a new note with a title, text and category, and return it with its new ID. Use this when the user asks to write down, save or remember something. It always adds a new note and never changes an existing one.",
  "inputSchema": {
    "type": "object",
    "properties": {
      "title": { "type": "string", "minLength": 1, "maxLength": 120, "description": "A short title for the note, up to 120 characters…" },
      "body": { "type": "string", "minLength": 1, "maxLength": 4000, "description": "The full text of the note, up to 4,000 characters." },
      "category": { "type": "string", "enum": ["customer", "supplier", "product", "order", "general"], "description": "What the note is about…" }
    },
    "required": ["title", "body", "category"]
  },
  "outputSchema": { "…": "id, title, body, category, createdAt" },
  "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
}
```

## Why the good version gets called correctly more often

| | `save` | `create_note` | Effect on the model |
|---|---|---|---|
| **Name** | A vague verb with no object | A verb plus a noun, matching `list_notes`, `get_note` and `delete_note` | "save" could mean a file, a setting or the chat's own memory, so the model may skip the tool or call it for the wrong job. `create_note` reads as part of a set. |
| **Description** | None | Says what it does, what it returns, when to use it and what it doesn't do | The name and description are all the model has when it chooses a tool. With no description it has to guess. "Write down, save or remember" matches the words users really type. |
| **Parameters** | `text` and a free-text `kind`, no descriptions | `title`, `body` and `category`, each described with limits | The model knows exactly what to fill in. With `kind` it makes up values such as "reminder" or "urgent". |
| **Choices** | Any string | An enum of five categories | An enum turns guessing into picking from a list, and the schema rejects anything else. |
| **Limits** | None | 1–120 and 1–4,000 characters, all fields required | Empty or huge input is refused before it's stored, with a message that says how to fix it. |
| **Result** | `"ok"` | A short summary plus structured content with the new ID | After "ok" the model can't say which note it saved, or get it or delete it later. With the ID it can. |
| **Errors** | Thrown | `isError` with a next step | A thrown error gives the model nothing to act on. A clear message lets it fix the call and retry. |
| **Annotations** | None | Not read-only, not destructive, not idempotent | Without hints the host assumes the worst and may ask the user about every call. With them it knows this tool adds data but deletes nothing, and that a blind retry isn't safe. |

## The hidden failures

A loose schema doesn't just make wrong calls more likely. It lets bad data in quietly, and the trouble shows up later in another tool. [test/bad-design.test.ts](test/bad-design.test.ts) proves both of these:

1. **The note that vanishes.** A user says "remind me to chase Bilal about the invoice". The model calls `save` with `kind: "reminder"`, which looks reasonable because nothing said otherwise. The tool answers "ok". But `list_notes` only shows the five known categories, so the note never appears. The user thinks it was saved and can't find it.
2. **The note that can't be read.** `save` accepts 5,000 characters. The note is stored, but `get_note` reports it as not found, because the stored note breaks the 4,000-character limit.

`create_note` refuses both at the door, and its message ("category must be one of: customer, supplier, product, order, general…") lets the model retry correctly in the same turn.

## The rule behind it

Tool names, descriptions and schemas are a prompt: the model reads them on every turn to decide what to call and how. Every word and every limit you add removes a guess. Every guess you leave in becomes a wrong call, or a call that seems to work but doesn't.

You check this in Claude and ChatGPT in the next part of the step, by trying realistic prompts that don't name any tool.
