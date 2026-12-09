Live MCP URL: https://learn-mcp-step-03.azharkhan-mcp.workers.dev/mcp

# Step 03 notes

The step 2 notes server, now offering the same notes through all three MCP primitives:

- **Tools** (the model decides when to call them): `list_notes`, `get_note`, `create_note`, `delete_note`.
- **Resources** (the app or the user decides what to attach): each note at `note://{id}`, read as markdown.
- **Prompt** (the user picks it): `summarize_notes`, with an optional `category`.

## The summarize_notes prompt

`summarize_notes` takes one optional argument, `category` (`customer`, `supplier`, `product`, `order` or `general`). The step README calls it a *tag*. I named it `category` because that is the field notes actually have, and a `tag` argument would have promised a filter the data can't support. An unknown category is refused with `-32602`. A blank category, which a client's form may send when the field is left empty, counts as no category.

The prompt returns one `user` message and reads no data itself. It doesn't paste the notes into the message, because they would be stale by the time the model answers and could fill the context. Instead it tells the model how to get them:

1. Page through `list_notes` with `nextCursor` until there are no more notes.
2. Keep only the requested category, if one was given.
3. Read each note with `get_note`, or use the note's text directly if I attached it as a `note://{id}` resource.
4. Summarize by category, with key points and follow-ups, naming the source note for each point. If no notes match, say so and suggest `create_note`.

The message says "if I attached it" rather than "read the resource" on purpose. Resources are controlled by the app, not the model. The model can't call `resources/read` itself, so it can use a note resource only when I (or the app) have put it in the conversation.

## Why MCP prompts are rarely used today

Prompts are still in the 2026-07-28 spec and aren't deprecated, but few servers ship them, and MCP's maintainers say they have mostly fallen out of use. The reasons:

- **A person has to start them.** A prompt only runs when someone opens a menu (often a slash menu), finds it and picks it. The model can't reach for it when it would help, so a good procedure sits unused unless the user already knows it's there.
- **Clients show them inconsistently.** Some clients list prompts in a menu, some hide them, and some don't show them at all. You can't count on a user in Claude, ChatGPT or another client seeing the same thing, so the MCP Inspector is the reliable way to test one.
- **They're only a message template.** A prompt returns messages and stops. It doesn't stay available for the rest of the task, can't carry extra files, and is a fixed set of instructions written for the whole server.
- **Users already type the request.** For something like "summarize my notes", the model will pick `list_notes` and `get_note` on its own from their descriptions. The prompt only saves typing and fixes the wording.

## How a skill served over MCP (step 10) differs

A skill is packaged know-how: instructions, plus optional files, that teach the model how to do a job with the server's tools. With the Skills over MCP extension (`io.modelcontextprotocol/skills`, in beta), the server provides skills, and they are built on resources (`skill://`).

| | MCP prompt (this step) | Skill over MCP (step 10) |
|---|---|---|
| **Who picks it** | The **user**, from the client's prompt menu | The **model**, by matching the task against the skill's description. The client may first ask the user to approve the skill, and asks again when its text changes |
| **When it loads** | Only when the user runs it: its full text goes into the conversation as messages, once | **Progressive disclosure**: only the short name and description are in context up front, and the full instructions load only when the task needs them |
| **What it holds** | A message template with string arguments | Instructions plus optional reference files, which can be tailored per company, because the server knows who is calling (served with `cacheScope: "private"`) |
| **Lifetime** | One message at the start of a task | Available whenever a matching task comes up, in any conversation |

**Why skills work better across clients:**

- **No special menu.** A skill doesn't depend on each client building a prompt menu and users finding it. The model decides from the description, which is the same mechanism every client already uses to pick tools, so a skill behaves the same wherever it's loaded.
- **It ships with the server.** The skill is versioned next to the tools it explains, so every connected client gets the same, current playbook, and users install nothing.
- **It fails gracefully.** A client without the skills extension still gets the tools, and their descriptions keep the rules that must always hold. A prompt that a client doesn't show is simply lost.
- **It saves context.** Only the description sits in context until the skill is needed, while a prompt's full text lands in the conversation every time it runs.

Support is still rolling out: the extension is in beta in Claude, and ChatGPT has partial support. So `summarize_notes` stays a small prompt here, and the reusable procedures move to skills in step 10.

## Tool, resource or prompt?

The test I applied to each feature:
- **Tool:** it has side effects, or the model needs to choose when to run it and with which arguments.
- **Resource:** it's read-only data with a stable address that a person or the app would want to attach on purpose.
- **Prompt:** it's a task a person starts on purpose, and the server only supplies the wording.

| Feature | Primitive | Why |
|---|---|---|
| `create_note` | Tool | It writes to KV. Anything with a side effect must be a tool: resources are read-only and prompts only build messages. It's not idempotent, so it's annotated `idempotentHint: false`. |
| `delete_note` | Tool | It's destructive and can't be undone. As a tool it carries `destructiveHint: true`, so the host asks the user before it runs, and a human can deny the call. |
| `list_notes` | Tool | The model needs to find notes in the middle of a task, choosing `limit` and passing `cursor` back to page. A resource can't take arguments, and the SDK doesn't page `resources/list`. |
| `get_note` | Tool | The model reads a note when it decides it needs one, for example while running `summarize_notes`. The model can't read a resource on its own, so it needs this tool even though the same note is also a resource. |
| `note://{id}` | Resource (template) | A note is read-only data with a stable address. A rep attaching "the Al-Noor note" on purpose is the user's or the app's decision, not the model's. It returns no JSON wrapper, just the note as markdown to read. |
| `summarize_notes` | Prompt | A manager starts it on purpose, and it fixes the wording of a task people repeat. It does nothing itself: it points the model at the tools and any attached resources. |

**Is the overlap a mistake?** `get_note` and `note://{id}` return the same note, and that's on purpose: the same data reached by two different deciders. The tool is for when the model decides. The resource is for when the person decides. Removing either would take a choice away from one of them. Both go through `getNote` in `src/notes/store.ts`, so they can't drift apart.

### What I'd move or change

1. **`summarize_notes` should become a skill in step 10.** It's a procedure that orchestrates several tools, which is exactly what skills are for. The model would load it whenever someone asks for a summary, instead of only when a user finds it in a menu. Until then it stays a prompt, because this step is about prompts and skills aren't built yet.
2. **Done: `create_note` and `get_note` also return a `resource_link` to `note://{id}`.** The spec allows tool results to carry resource links, so a client can offer to attach a note the model just found or created, which ties the tool to the resource. The text summary stays first, for clients that don't show links. The link is built once, by `noteLink()` in `src/notes/uri.ts`, which keeps MCP addresses out of the KV store module.
3. **Add an optional `category` filter to `list_notes`.** `summarize_notes` currently has the model list every note and skip the ones in other categories. Filtering on the server would mean fewer tokens and fewer calls. One catch: the category lives in KV key metadata and KV can't filter on it, so the tool would still read every page itself. The real fix is a database query, which comes with Neon in step 5. Worth doing then, not now.
4. **Done: removed `src/tools/bad/save.ts` and `test/bad-design.test.ts` from this step.** They were step 2's tool-design comparison, and the comment in `save.ts` pointed to `tool-design-comparison.md`, which wasn't copied, so in step 3 the reference was broken. The comparison stays in `step-02-tool-design/`, where it's graded.
5. **Nothing should move from a tool to a resource or back.** Every tool either writes, needs arguments, or must be reachable by the model. The one resource is pure, addressable data a person attaches.

## Resources and notifications: limits I chose to accept

- **`resources/list` shows at most 100 notes.** The SDK doesn't page `resources/list`, so the server caps it. `list_notes` still pages through every note.
- **Note resources are never cached** (`cacheScope: "private"`, `ttlMs: 0`), because notes become per-user in step 4.
- **The list-changed notice reaches only `subscriptions/listen` streams open on the same handler, in the same isolate.** `handler.notify` posts to an in-memory bus. That's enough with `npm run dev`, and a client that misses the notice still sees the change the next time it lists resources. Reaching every isolate needs shared state (Durable Objects, step 11). KV lists can also lag by about a minute.

## How each client shows resources and prompts

What I saw when testing the deployed server on 2026-12-09:

| Client | Tools | Resources (`note://{id}`) | Prompt (`summarize_notes`) |
|---|---|---|---|
| Claude Desktop | Work: `create_note` tested | I couldn't find them | Shown under **+** → **Plugins** |
| ChatGPT (custom MCP server) | Work: `create_note` and `list_notes` tested | Not shown in the **+**, **@** or **/** menus | Not shown in the **+**, **@** or **/** menus |
| MCP Inspector 2.18 | Tools (4) | Resources (3). I read a note as a resource | Prompts (1). I ran `summarize_notes` |

The server returns all three primitives: the Inspector shows every one of them. What reaches the user depends on the client. Tools worked in both chat clients. Of the two, only Claude Desktop showed the prompt, and neither showed the resources: they appeared only in the Inspector. That's why the tools must stand on their own, and why the MCP Inspector is the fallback for checking resources and prompts.

### Screenshots

| File | What it shows |
|---|---|
| `claude-1.png` | Claude Desktop asks to use **Create a note** from the Stockroom Step 03 connector for "Al-Noor Traders reorder" (customer), with the warning that Anthropic hasn't reviewed the connector, and **Allow once**. |
| `claude-2.png` | Claude Desktop after `create_note`: it saved the customer note "Al-Noor Traders reorder" (40 cartons of tea by Friday, 11 December). |
| `claude-3.png` | Claude Desktop's **+** → **Plugins** menu, with **Summarize notes** from the connector listed: the prompt. |
| `claude-4.png` | Claude Desktop's **Enter prompt inputs** dialog for `summarize_notes`, with **Category** set to `customer`. |
| `claude-5.png` | The prompt added to the message as a text attachment (`summarize_notes_text`, 8 lines), with the question "What does customer want?". |
| `claude.png` | Claude's answer after running the prompt: the Al-Noor Traders reorder, with a key point and an action item, each naming the note it came from. |
| `chatgpt-1.png` | ChatGPT running `create_note` for the supplier note "Hamza Packaging price". It asks to **Allow file materialization** of one file attachment returned by the connector, probably the note's `resource_link`. |
| `chatgpt-2.png` | ChatGPT after `create_note`: the supplier note "Hamza Packaging price" (carton prices go up 8% next month), saved 9 December 2026. |
| `chatgpt-3.png` | ChatGPT answering "What notes do I have?" with `list_notes`: one note, "Hamza Packaging price". |
| `chatgpt-4.png` | MCP Inspector 2.18 **Connection Info** for `learn-mcp-step-03`: protocol 2025-11-25 (legacy era), Streamable HTTP, and server capabilities Tools (4), Resources (3), Prompts (1). |
| `chatgpt.png` | MCP Inspector **Resources**: three note URIs and the **Note** template. One note, "Hamza Packaging price", is read as a resource at `note://04f35887-…`, as `text/markdown`. |
| `chatgpt-6.png` | MCP Inspector **Prompts**: **Summarize notes** with the `category` argument set to `supplier`, before **Get Prompt**. |
| `chatgpt-7.png` | MCP Inspector showing the messages `summarize_notes` returned for `supplier`: the four steps that tell the model to use `list_notes`, `get_note` and attached `note://{id}` resources. |

`chatgpt.png`, `chatgpt-4.png`, `chatgpt-6.png` and `chatgpt-7.png` are from the MCP Inspector, not ChatGPT. ChatGPT showed no resources or prompts, so the Inspector stands in for them.

## Practice questions

Practice: 1 D, 2 B, 3 B, 4 C, 5 D, 6 A, 7 B, 8 C, 9 D, 10 B, 11 C, 12 C, 13 A, 14 A, 15 C

## Reflection

What I learned: Skills are now used more than prompts.
What was hard and how I got past it: I couldn't find resources or prompts in ChatGPT, so I checked them with the MCP Inspector instead.
What I will learn next on my own: Why ChatGPT listed only one note when there were more.