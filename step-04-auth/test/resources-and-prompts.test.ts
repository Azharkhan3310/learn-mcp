import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { authed } from "./oauth";
import { createServer } from "../src/server";

const PROTOCOL_VERSION = "2026-07-28";

type RpcError = { code: number; message: string };
type RpcResponse<T> = { id: number; result?: T; error?: RpcError };

let nextId = 1;

type Fetcher = (request: Request) => Promise<Response>;
// Every request goes through the Worker with a valid access token, as a
// signed-in user would send it.
const worker: Fetcher = authed;

// Sends one JSON-RPC request the way a 2026-07-28 client does: no session and
// no initialize call, each request on its own.
async function rpc<T>(
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
  fetcher: Fetcher = worker,
): Promise<RpcResponse<T>> {
  const id = nextId++;
  const headers: Record<string, string> = {
    Host: "localhost",
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;
  const response = await fetcher(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as RpcResponse<T>;
  expect(body.id).toBe(id);
  return body;
}

type ToolResult = { isError?: boolean; structuredContent?: Record<string, unknown> };

async function createNote(title: string, category = "customer", fetcher: Fetcher = worker): Promise<string> {
  const body = await rpc<ToolResult>(
    "tools/call",
    { name: "create_note", arguments: { title, body: `Body of ${title}`, category } },
    "create_note",
    fetcher,
  );
  expect(body.result?.isError).toBeFalsy();
  return body.result!.structuredContent!.id as string;
}

type ReadResult = { contents: { uri: string; mimeType?: string; text?: string }[]; cacheScope?: string };

function read(uri: string) {
  return rpc<ReadResult>("resources/read", { uri }, uri);
}

describe("notes as resources", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("publishes the note://{id} template", async () => {
    const body = await rpc<{ resourceTemplates: { uriTemplate: string; name: string; mimeType?: string }[] }>(
      "resources/templates/list",
    );
    expect(body.result!.resourceTemplates).toContainEqual(
      expect.objectContaining({ name: "note", uriTemplate: "note://{id}", mimeType: "text/markdown" }),
    );
  });

  it("reads a note created by the tool, in a separate request", async () => {
    const id = await createNote("Al-Noor Traders reorder");
    const body = await read(`note://${id}`);
    expect(body.error).toBeUndefined();
    const [content] = body.result!.contents;
    expect(content).toMatchObject({ uri: `note://${id}`, mimeType: "text/markdown" });
    expect(content!.text).toContain("# Al-Noor Traders reorder");
    expect(content!.text).toContain("Category: customer");
    expect(content!.text).toContain("Body of Al-Noor Traders reorder");
    // Notes become per-user in step 4: no shared cache may keep them.
    expect(body.result!.cacheScope).toBe("private");
  });

  it("lists a new note as a resource", async () => {
    const id = await createNote("Listed as a resource");
    const body = await rpc<{ resources: { uri: string; name: string; mimeType?: string }[] }>("resources/list");
    expect(body.result!.resources).toContainEqual(
      expect.objectContaining({ uri: `note://${id}`, name: "Listed as a resource", mimeType: "text/markdown" }),
    );
  });

  // The spec: a missing resource is -32602, never an empty contents array.
  it.each([
    ["an unknown note", () => `note://${crypto.randomUUID()}`],
    ["a deleted note", async () => {
      const id = await createNote("Gone soon");
      await rpc("tools/call", { name: "delete_note", arguments: { id } }, "delete_note");
      return `note://${id}`;
    }],
    ["an id that isn't a UUID", () => "note://not-a-uuid"],
  ])("answers %s with Resource not found", async (_label, makeUri) => {
    const body = await read(await makeUri());
    expect(body.result).toBeUndefined();
    expect(body.error!.code).toBe(-32602);
  });

  it("links create_note and get_note results to the note's resource", async () => {
    type LinkedResult = ToolResult & { content: { type: string; uri?: string; name?: string }[] };
    const created = await rpc<LinkedResult>(
      "tools/call",
      { name: "create_note", arguments: { title: "Linked note", body: "Attach me", category: "order" } },
      "create_note",
    );
    const id = created.result!.structuredContent!.id as string;
    const fetched = await rpc<LinkedResult>("tools/call", { name: "get_note", arguments: { id } }, "get_note");

    for (const body of [created, fetched]) {
      // Text first, for clients that don't show links; then the link.
      expect(body.result!.content[0]!.type).toBe("text");
      expect(body.result!.content[1]).toMatchObject({ type: "resource_link", uri: `note://${id}`, name: "Linked note" });
    }
    // The link points at a resource that really reads back.
    const read = await rpc<ReadResult>("resources/read", { uri: `note://${id}` }, `note://${id}`);
    expect(read.result!.contents[0]!.text).toContain("Attach me");
  });

  type Completion = { completion: { values: string[] } };
  function complete(value: string) {
    return rpc<Completion>("completion/complete", {
      ref: { type: "ref/resource", uri: "note://{id}" },
      argument: { name: "id", value },
    });
  }

  it("autocompletes a note's id in note://{id}", async () => {
    const id = await createNote("Complete me");
    const body = await complete(id.slice(0, 8));
    expect(body.result!.completion.values).toContain(id);
  });

  it("offers no suggestions, and no KV details, when autocomplete can't reach storage", async () => {
    vi.spyOn(env.NOTES, "list").mockRejectedValue(new Error("internal: KV LIST failed (code 10001)"));
    const body = await complete("a");
    expect(body.error).toBeUndefined();
    expect(body.result!.completion.values).toEqual([]);
    expect(JSON.stringify(body)).not.toContain("10001");
  });

  it("hides storage details when KV fails", async () => {
    vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("internal: KV GET failed (code 10001)"));
    const body = await read(`note://${crypto.randomUUID()}`);
    expect(body.error!.code).toBe(-32603);
    expect(body.error!.message).not.toContain("10001");
  });
});

describe("summarize_notes prompt", () => {
  type Prompt = { name: string; title?: string; arguments?: { name: string; required?: boolean }[] };
  type GetPrompt = { messages: { role: string; content: { type: string; text: string } }[] };

  it("is listed with one optional category argument", async () => {
    const body = await rpc<{ prompts: Prompt[] }>("prompts/list");
    const prompt = body.result!.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.title).toBe("Summarize notes");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "category", required: false })]);
  });

  it("tells the model to use the notes tools, for all notes", async () => {
    const body = await rpc<GetPrompt>("prompts/get", { name: "summarize_notes" }, "summarize_notes");
    const [message] = body.result!.messages;
    expect(message!.role).toBe("user");
    expect(message!.content.text).toContain("Summarize all my notes");
    expect(message!.content.text).toContain("list_notes");
    expect(message!.content.text).toContain("get_note");
  });

  it("narrows to one category when given", async () => {
    const body = await rpc<GetPrompt>(
      "prompts/get",
      { name: "summarize_notes", arguments: { category: "supplier" } },
      "summarize_notes",
    );
    expect(body.result!.messages[0]!.content.text).toContain("only my supplier notes");
  });

  // A client's form may send "" when the user leaves the optional field blank.
  it("treats a blank category as no category", async () => {
    const body = await rpc<GetPrompt>(
      "prompts/get",
      { name: "summarize_notes", arguments: { category: "" } },
      "summarize_notes",
    );
    expect(body.error).toBeUndefined();
    expect(body.result!.messages[0]!.content.text).toContain("Summarize all my notes");
  });

  it("refuses a category that doesn't exist", async () => {
    const body = await rpc<GetPrompt>(
      "prompts/get",
      { name: "summarize_notes", arguments: { category: "invoice" } },
      "summarize_notes",
    );
    expect(body.result).toBeUndefined();
    expect(body.error!.code).toBe(-32602);
  });
});

describe("list-changed notification", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A handler built around a spy, so the test sees exactly when the tools
  // report a change. The real Worker passes handler.notify.resourcesChanged.
  // This handler skips the Worker's token check, so it supplies a fixed
  // identity itself, as the Worker would after verifying a token.
  function spiedHandler() {
    const onNotesChanged = vi.fn();
    const identity = { userId: "spy-user", orgId: "spy-org", role: "member" as const };
    const handler = createMcpHandler(() => createServer({ identity, onNotesChanged }), { route: "/mcp" });
    const fetcher: Fetcher = (request) => handler.fetch(request);
    return { onNotesChanged, fetcher };
  }

  it("fires after a create and after a delete", async () => {
    const { onNotesChanged, fetcher } = spiedHandler();
    const id = await createNote("Notify me", "general", fetcher);
    expect(onNotesChanged).toHaveBeenCalledTimes(1);

    await rpc("tools/call", { name: "delete_note", arguments: { id } }, "delete_note", fetcher);
    expect(onNotesChanged).toHaveBeenCalledTimes(2);
  });

  it("doesn't fire when nothing changed", async () => {
    const { onNotesChanged, fetcher } = spiedHandler();
    // A delete of a note that isn't there, and a create whose write fails.
    await rpc("tools/call", { name: "delete_note", arguments: { id: crypto.randomUUID() } }, "delete_note", fetcher);
    vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("network"));
    await rpc(
      "tools/call",
      { name: "create_note", arguments: { title: "Never saved", body: "x", category: "general" } },
      "create_note",
      fetcher,
    );
    expect(onNotesChanged).not.toHaveBeenCalled();
  });
});
