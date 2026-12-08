Live MCP URL: https://learn-mcp-step-01.azharkhan-mcp.workers.dev/mcp

# Step 01 notes

A minimal, stateless remote MCP server on Cloudflare Workers with two read-only tools: `greet` (a required `name`) and `get_time` (an optional IANA `timezone`, UTC by default). There is no auth yet, so anyone with the URL can call them.

## Files

- `src/index.ts`: the Worker entry. Creates the `createMcpHandler` once at module level and serves `/mcp`.
- `src/server.ts`: the factory the handler calls on every request. It builds a fresh `McpServer` and registers the tools, so no request shares state with another.
- `src/tools/`: one file per tool, each with Zod input and output schemas and read-only annotations.
- `test/stateless.test.ts`: sends 20 concurrent `greet` calls and checks each reply has its own name.

## Run it locally

```powershell
npm install
npm run dev
```

The server runs at `http://localhost:8787/mcp`. To inspect it, run `npx @modelcontextprotocol/inspector@latest`, choose **Streamable HTTP**, enter that URL and click **Connect**. Use the latest Inspector: the 2026-07-28 transport needs `Mcp-Method` (and `Mcp-Name` for tool calls) headers that match the request body, and older versions don't send them.

## Test it

```powershell
npm test
npm run typecheck
```

`npm test` runs Vitest inside the Workers runtime through `@cloudflare/vitest-plugin`. `npm run typecheck` regenerates `worker-configuration.d.ts` with `wrangler types`, then type-checks with TypeScript 7 (`noEmit`; Wrangler does the bundling).

## Deploy it

```powershell
npx wrangler login
npm run deploy
```

The first deploy needs a workers.dev subdomain on the Cloudflare account (set once under **Workers & Pages**). A brand-new subdomain can fail TLS for a minute or two while its certificate is issued. Redeploying updates the same URL.

## Connect it

- **Claude:** Customize → Connectors → Add custom connector, paste the URL above, choose no sign-in, then turn the connector on in a chat from the **+** menu.
- **ChatGPT:** chatgpt.com/plugins → **+** → Add custom MCP server, paste the URL, choose **No authentication**, create and install it, then pick it with `@` in a chat.

Screenshots: `claude.png` and `chatgpt.png`.

## What I found along the way

- A test `Request` has no `Host` header, and the handler answers 403 without one (it guards against DNS rebinding), so the test sends `Host: localhost`.
- The concurrency test still passes if the `McpServer` is shared at module level, because these tools keep no state. It proves no request data leaks, not that the factory runs per request.

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 C, 5 A, 6 B, 7 B, 8 D, 9 B, 10 C

## Reflection

what I learned: PowerShell not runs npx command that runs npx.cmd
what was hard and how I got past it: how to call custom connector in claude and i found it in plus option under the text bar then get into plugins and there i found connectors option 
what I will learn next on my own: explore more about clouflare 