import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Builds one tools/call request to greet, the way a 2026-07-28 client sends it:
// no session and no initialize call. The protocol version and capabilities
// travel in _meta, and the Mcp-Method and Mcp-Name headers must match the body.
function greetRequest(id: number, name: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // A real client always sends Host. The handler checks it against an
      // allow-list (localhost here) to block DNS-rebinding attacks, and
      // answers 403 without it.
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

type GreetResponse = {
  id: number;
  result?: {
    isError?: boolean;
    content: { type: string; text: string }[];
    structuredContent?: { greeting: string };
  };
  error?: unknown;
};

describe("stateless server", () => {
  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${String(i + 1).padStart(2, "0")}`);

    // Fire all 20 at once, so they overlap inside the same isolate. This catches
    // request data kept in module scope. It can't catch a shared McpServer on
    // its own while the tools keep no state: that rule is kept in server.ts.
    const responses = await Promise.all(
      names.map((name, i) => exports.default.fetch(greetRequest(i + 1, name))),
    );

    const bodies = await Promise.all(
      responses.map(async (response) => {
        expect(response.status).toBe(200);
        return (await response.json()) as GreetResponse;
      }),
    );

    bodies.forEach((body, i) => {
      const name = names[i]!;
      // Each reply must answer its own request ID...
      expect(body.id).toBe(i + 1);
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBeFalsy();

      // ...and greet its own name, and no other caller's.
      const greeting = body.result?.structuredContent?.greeting ?? "";
      expect(greeting).toContain(name);
      expect(body.result?.content[0]?.text).toContain(name);
      for (const other of names) {
        if (other !== name) expect(greeting).not.toContain(other);
      }
    });
  });
});
