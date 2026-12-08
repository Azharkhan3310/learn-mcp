Live MCP URL: https://learn-mcp-step-02.azharkhan-mcp.workers.dev/mcp

# Step 02 notes

The step 1 server, turned into a notes toolset stored in Workers KV: `list_notes`, `get_note`, `create_note` and `delete_note`. The notes live in KV, not in the Worker's memory, because any copy of the Worker may answer the next call. There is no auth yet, so anyone with the URL shares the same notes.

## Files

- `src/index.ts`: the Worker entry. Creates the `createMcpHandler` once at module level and serves `/mcp`.
- `src/server.ts`: builds a fresh `McpServer` on every request and registers the four notes tools.
- `src/notes/store.ts`: the note schemas (with error messages the model can act on) and every KV call. Tools never touch KV directly.
- `src/tools/`: one file per tool, each with input and output schemas, annotations, and structured content plus a short text summary.
- `src/tools/errors.ts`: shared error results. Tools return `isError` with a next step instead of throwing.
- `src/tools/bad/save.ts`: a deliberately bad version of `create_note`, **not registered**, kept for the comparison in `tool-design-comparison.md`.
- `test/notes.test.ts`: tool definitions and annotations, every tool's results, paging, bad input, and KV failures.
- `test/bad-design.test.ts`: proves the bad tool's two hidden bugs.

## Run it locally

```powershell
npm install
npm run dev
```

The server runs at `http://localhost:8787/mcp`, with a local KV simulation, so it never touches the real notes. To inspect it, run `npx @modelcontextprotocol/inspector@latest`, choose **Streamable HTTP**, enter that URL and click **Connect**.

## Test it

```powershell
npm test
npm run typecheck
```

`npm test` runs Vitest inside the Workers runtime through `@cloudflare/vitest-plugin`. `npm run typecheck` regenerates `worker-configuration.d.ts` with `wrangler types` (which adds the `NOTES` binding), then type-checks with TypeScript 7.

## Deploy it

```powershell
npx wrangler login
npm run deploy
```

The Worker is `learn-mcp-step-02`, so step 1 stays live beside it. It is bound to this step's own KV namespace, `learn-mcp-step-02-notes`, as `NOTES` in `wrangler.jsonc`. On a fresh account, create the namespace first with `npx wrangler kv namespace create learn-mcp-step-02-notes` and put the id it prints on the `NOTES` binding (not on a second binding).

## Connect it

- **Claude:** Customize → Connectors → Add custom connector, paste the URL above, choose no sign-in, then turn the connector on in a chat from the **+** menu.
- **ChatGPT:** chatgpt.com/plugins → **+** → Add custom MCP server, paste the URL, choose **No authentication**, create and install it, then pick it with `@` in a chat.

Screenshots: `claude.png` and `chatgpt.png`.

## Practice questions

Practice: 1 B, 2 A, 3 C, 4 C, 5 A, 6 B, 7 B, 8 A, 9 C, 10 D

## Reflection

what I learned: AI should ask before write, edit and delete tasks 
what was hard and how I got past it: i wrongly binding KV id but correct it before deployment
what I will learn next on my own: what means of being "eventually consistent" of KV
