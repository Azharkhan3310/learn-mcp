import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { accessToken, base, signUp, type TestUser, withToken } from "./oauth";

// Per-user notes and the admin-only tool, through the real Worker with real
// tokens: two users, one of them demoted or in another company, each calling
// /mcp as themselves.

const PROTOCOL_VERSION = "2026-07-28";
const META = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

type Caller = TestUser & { token: string };
type RpcBody = {
  result?: {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    contents?: Array<{ text?: string }>;
    resources?: Array<{ uri: string }>;
  };
  error?: { code: number; message: string };
};

async function caller(name: string): Promise<Caller> {
  const user = await signUp(name);
  return { ...user, token: await accessToken(user) };
}

async function rpc(who: Caller, method: string, params: Record<string, unknown>, name?: string): Promise<RpcBody> {
  const headers: Record<string, string> = {
    Host: new URL(base).host,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;
  const response = await withToken(
    new Request(`${base}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    }),
    who.token,
  );
  // A tool error is a 200 with isError; a protocol error (such as a resource
  // that isn't found) is a JSON-RPC error, which may come with a 4xx status.
  // Either way it is never a sign-in problem.
  expect([401, 403]).not.toContain(response.status);
  return response.json<RpcBody>();
}

const callTool = (who: Caller, tool: string, args: Record<string, unknown> = {}) =>
  rpc(who, "tools/call", { name: tool, arguments: args }, tool);

async function createNote(who: Caller, title: string): Promise<string> {
  const body = await callTool(who, "create_note", { title, body: `${title} body`, category: "customer" });
  expect(body.result?.isError).toBeFalsy();
  return body.result!.structuredContent!.id as string;
}

describe("notes are per user", () => {
  it("stores notes under org:<orgId>:user:<userId>:note:<noteId>", async () => {
    const ayesha = await caller("Ayesha");
    const id = await createNote(ayesha, "Key layout");
    const stored = await env.NOTES.get(`org:${ayesha.orgId}:user:${ayesha.userId}:note:${id}`);
    expect(stored).not.toBeNull();
    expect(await env.NOTES.get(`note:${id}`)).toBeNull();
  });

  it("one user can't read, list, attach or delete another user's note", async () => {
    const ayesha = await caller("Ayesha");
    const bilal = await caller("Bilal");
    const id = await createNote(ayesha, "Ayesha's private note");

    // get_note: not found, the same answer as for an ID that doesn't exist.
    const read = await callTool(bilal, "get_note", { id });
    expect(read.result?.isError).toBe(true);
    expect(JSON.stringify(read)).not.toContain("Ayesha's private note");

    // list_notes: Bilal's list doesn't include it.
    const list = await callTool(bilal, "list_notes", {});
    const listed = (list.result?.structuredContent?.notes ?? []) as Array<{ id: string }>;
    expect(listed.map((n) => n.id)).not.toContain(id);

    // The note:// resource: not readable, not listed.
    const resource = await rpc(bilal, "resources/read", { uri: `note://${id}` });
    expect(resource.error).toBeDefined();
    const resources = await rpc(bilal, "resources/list", {});
    expect(resources.result?.resources?.map((r) => r.uri) ?? []).not.toContain(`note://${id}`);

    // delete_note: refused, and Ayesha's note is still there.
    const del = await callTool(bilal, "delete_note", { id });
    expect(del.result?.isError).toBe(true);
    const stillThere = await callTool(ayesha, "get_note", { id });
    expect(stillThere.result?.isError).toBeFalsy();
  });

  it("keeps two users of the same company apart too", async () => {
    const ayesha = await caller("Ayesha");
    // Kamran moves into Ayesha's company as a member. (Leaving him only in
    // that company keeps the test on the consent path; a user in two
    // companies would first choose one on /select-company.)
    const kamran = await signUp("Kamran");
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(kamran.userId),
      env.AUTH_DB.prepare(
        `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`,
      ).bind(crypto.randomUUID(), ayesha.orgId, kamran.userId, Date.now()),
    ]);
    await env.AUTH_DB.prepare(`UPDATE session SET activeOrganizationId = ? WHERE userId = ?`)
      .bind(ayesha.orgId, kamran.userId)
      .run();
    const kamranCaller = { ...kamran, orgId: ayesha.orgId, token: await accessToken(kamran) };

    const id = await createNote(ayesha, "Same company, still private");
    const read = await callTool(kamranCaller, "get_note", { id });
    expect(read.result?.isError).toBe(true);
  });
});

describe("list_company_members", () => {
  it("lists the company's members for an admin", async () => {
    const admin = await caller("Sana");
    const body = await callTool(admin, "list_company_members");
    expect(body.result?.isError).toBeFalsy();
    const members = body.result?.structuredContent?.members as Array<{ userId: string; role: string }>;
    expect(members).toEqual([expect.objectContaining({ userId: admin.userId, role: "admin" })]);
  });

  it("returns a clear 403-style error to a member", async () => {
    const member = await caller("Usman");
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(member.userId).run();

    const body = await callTool(member, "list_company_members");
    expect(body.result?.isError).toBe(true);
    const text = body.result?.content?.[0]?.text ?? "";
    expect(text).toMatch(/^Forbidden \(403\)/);
    expect(text).toContain("only for company admins");
    expect(body.result?.structuredContent).toBeUndefined();
  });

  it("never shows another company's members", async () => {
    const first = await caller("First");
    const second = await caller("Second");
    const body = await callTool(first, "list_company_members");
    const ids = (body.result?.structuredContent?.members as Array<{ userId: string }>).map((m) => m.userId);
    expect(ids).not.toContain(second.userId);
  });
});
