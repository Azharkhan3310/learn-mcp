import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authed } from "./oauth";

const PROTOCOL_VERSION = "2026-07-28";

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  // Each test knows the shape of the tool it called.
  structuredContent?: Record<string, unknown>;
};

type RpcResponse = { id: number; result?: ToolResult; error?: { message: string } };

let nextId = 1;

// Sends one tools/call the way a 2026-07-28 client does: no session and no
// initialize call. Every call is a separate HTTP request, so anything a tool
// kept in memory instead of KV would not be a fair test of a real client.
async function callTool(name: string, args: Record<string, unknown>): Promise<RpcResponse> {
  const id = nextId++;
  const response = await authed(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        // The handler checks Host against an allow-list to block DNS rebinding.
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as RpcResponse;
  expect(body.id).toBe(id);
  return body;
}

// A call the server refused, either as a JSON-RPC error or as a tool error.
function isRefused(body: RpcResponse): boolean {
  return body.error !== undefined || body.result?.isError === true;
}

async function create(title: string, category = "general"): Promise<string> {
  const body = await callTool("create_note", { title, body: `Body of ${title}`, category });
  expect(isRefused(body)).toBe(false);
  return body.result!.structuredContent!.id as string;
}

type ListedTool = {
  name: string;
  title?: string;
  outputSchema?: unknown;
  annotations?: Record<string, boolean>;
};

async function listTools(): Promise<ListedTool[]> {
  const response = await authed(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { result: { tools: ListedTool[] } };
  return body.result.tools;
}

describe("tool definitions", () => {
  // Hosts decide when to ask the user from these hints, so a wrong one is a
  // real bug: a write tool marked read-only could run without the user's OK.
  it("marks the read tools read-only and delete_note destructive", async () => {
    const tools = Object.fromEntries((await listTools()).map((t) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_company_members", "list_notes", "whoami"]);

    expect(tools.list_notes!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.get_note!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.create_note!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.delete_note!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.whoami!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.list_company_members!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("gives every tool a title and an output schema", async () => {
    for (const tool of await listTools()) {
      expect(tool.title, tool.name).toBeTruthy();
      expect(tool.outputSchema, tool.name).toBeDefined();
    }
  });
});

describe("notes toolset", () => {
  // Every successful call returns both forms: structuredContent for the
  // client, matching the outputSchema, and a short text line for the model
  // and for clients that don't read structuredContent.
  it("returns structured content and a text summary from every tool", async () => {
    const created = await callTool("create_note", { title: "Both forms", body: "Check", category: "general" });
    const id = created.result!.structuredContent!.id as string;
    const results = [
      created,
      await callTool("list_notes", {}),
      await callTool("get_note", { id }),
      await callTool("delete_note", { id }),
    ];
    for (const body of results) {
      expect(body.result?.isError).toBeFalsy();
      expect(body.result!.structuredContent).toBeDefined();
      expect(body.result!.content[0]!.type).toBe("text");
      expect(body.result!.content[0]!.text.length).toBeGreaterThan(0);
    }
  });

  it("creates a note and reads it back in a separate request", async () => {
    const created = await callTool("create_note", {
      title: "Call back Al-Noor Traders",
      body: "They want 40 cartons of tea by Friday.",
      category: "customer",
    });
    expect(created.result?.isError).toBeFalsy();
    const id = created.result!.structuredContent!.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.result!.content[0]!.text).toContain(id);

    const read = await callTool("get_note", { id });
    expect(read.result?.isError).toBeFalsy();
    expect(read.result!.structuredContent).toMatchObject({
      id,
      title: "Call back Al-Noor Traders",
      body: "They want 40 cartons of tea by Friday.",
      category: "customer",
    });
  });

  it("lists notes a page at a time with a cursor", async () => {
    const ids = [await create("Page note A"), await create("Page note B"), await create("Page note C")];

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await callTool("list_notes", cursor ? { limit: 2, cursor } : { limit: 2 });
      expect(page.result?.isError).toBeFalsy();
      const content = page.result!.structuredContent as { notes: { id: string; body?: string }[]; nextCursor?: string };
      expect(content.notes.length).toBeLessThanOrEqual(2);
      // The list shows summaries only, never the full text.
      for (const note of content.notes) {
        expect(note.body).toBeUndefined();
        seen.push(note.id);
      }
      cursor = content.nextCursor;
      pages++;
    } while (cursor && pages < 50);

    expect(pages).toBeGreaterThan(1);
    for (const id of ids) expect(seen).toContain(id);
  });

  it("deletes a note, and a second delete or a read reports it is gone", async () => {
    const id = await create("Delete me");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result?.isError).toBeFalsy();
    expect(deleted.result!.structuredContent).toMatchObject({ id, title: "Delete me", deleted: true });

    const again = await callTool("delete_note", { id });
    expect(again.result?.isError).toBe(true);
    expect(again.result!.content[0]!.text).toContain("list_notes");

    const read = await callTool("get_note", { id });
    expect(read.result?.isError).toBe(true);
  });

  it("returns a recoverable error for an unknown ID", async () => {
    const body = await callTool("get_note", { id: crypto.randomUUID() });
    expect(body.result?.isError).toBe(true);
    // The error points the model to the tool that finds valid IDs.
    expect(body.result!.content[0]!.text).toContain("list_notes");
  });

  // Bad input comes back as an isError result (not a thrown error or a
  // JSON-RPC error), and its text says how to fix the call.
  it.each([
    ["create_note", { title: "", body: "x", category: "general" }, "title can't be empty"],
    ["create_note", { title: "x".repeat(121), body: "x", category: "general" }, "120 characters or fewer"],
    ["create_note", { title: "Hi", body: "x", category: "invoice" }, "category must be one of: customer, supplier"],
    ["create_note", { title: "Hi", category: "general" }, "body is required"],
    ["create_note", { title: "Hi", body: "x".repeat(4001), category: "general" }, "4,000 characters or fewer"],
    ["get_note", { id: "not-a-uuid" }, "Call list_notes to find the ID"],
    ["delete_note", {}, "id must be a note ID"],
    ["list_notes", { limit: 500 }, "limit can be at most 50"],
    ["list_notes", { limit: 2.5 }, "whole number from 1 to 50"],
  ] as const)("explains how to fix bad input to %s (%j)", async (tool, args, hint) => {
    const body = await callTool(tool, args);
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
    expect(body.result!.content[0]!.text).toContain(hint);
  });

  it("tells the model to start again when a cursor returns nothing", async () => {
    await create("Cursor end note");
    const past = await callTool("list_notes", { limit: 1, cursor: "past-the-end-cursor" });
    // Local KV returns an empty page for an unknown cursor; real KV may reject
    // it. Either way the model must be told to start again without a cursor.
    expect(past.result!.content[0]!.text).toContain("without cursor");
  });

  describe("when KV fails", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("returns a recoverable error instead of throwing, and hides internal details", async () => {
      vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("internal: KV GET failed (code 10001)"));
      const body = await callTool("get_note", { id: crypto.randomUUID() });
      expect(body.error).toBeUndefined();
      expect(body.result?.isError).toBe(true);
      expect(body.result!.content[0]!.text).toContain("Try again in a moment");
      expect(body.result!.content[0]!.text).not.toContain("10001");
    });

    it("warns that a failed create may have saved the note", async () => {
      vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("network"));
      const body = await callTool("create_note", { title: "Maybe saved", body: "x", category: "general" });
      expect(body.result?.isError).toBe(true);
      expect(body.result!.content[0]!.text).toContain("isn't saved twice");
    });

    it("tells the model a failed delete is safe to retry", async () => {
      const id = await create("Retry delete");
      vi.spyOn(env.NOTES, "delete").mockRejectedValue(new Error("network"));
      const body = await callTool("delete_note", { id });
      expect(body.result?.isError).toBe(true);
      expect(body.result!.content[0]!.text).toContain("safe to call delete_note again");
    });
  });

  it("keeps 20 concurrent creates apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent ${String(i + 1).padStart(2, "0")}`);

    // Fired at once, so they overlap inside one isolate. Each must save and
    // return its own note, never another caller's.
    const ids = await Promise.all(titles.map((title) => create(title)));
    expect(new Set(ids).size).toBe(20);

    const reads = await Promise.all(ids.map((id) => callTool("get_note", { id })));
    reads.forEach((read, i) => {
      expect(read.result!.structuredContent!.title).toBe(titles[i]);
    });
  });
});
