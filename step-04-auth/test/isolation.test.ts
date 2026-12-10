import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcpRequest } from "./mcp";
import { accessToken, base, signUp, type TestUser, withToken } from "./oauth";

// Per-user notes and the admin-only tool, through the real Worker with real
// tokens: two users, one of them demoted or in another company, each calling
// /mcp as themselves.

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
  const response = await withToken(mcpRequest(method, params, { name }), who.token);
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

describe("companies are isolated", () => {
  // The hard case: the same person in two companies, so only the company in
  // the token tells the two connections apart.
  it("keeps one user's notes in two companies apart", async () => {
    const first = await caller("Two Companies");
    const id = await createNote(first, "Only in the first company");

    // Move to a second company and connect again.
    const other = await signUp("Second Company");
    await env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`,
    )
      .bind(crypto.randomUUID(), other.orgId, first.userId, Date.now())
      .run();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ? AND organizationId = ?`)
      .bind(first.userId, first.orgId)
      .run();
    await env.AUTH_DB.prepare(`UPDATE session SET activeOrganizationId = ? WHERE userId = ?`)
      .bind(other.orgId, first.userId)
      .run();
    const second: Caller = { ...first, orgId: other.orgId, token: await accessToken(first) };

    // Back in both companies, with one token for each.
    await env.AUTH_DB.prepare(
      `INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`,
    )
      .bind(crypto.randomUUID(), first.orgId, first.userId, Date.now())
      .run();

    expect((await callTool(first, "get_note", { id })).result?.isError).toBeFalsy();
    expect((await callTool(second, "get_note", { id })).result?.isError).toBe(true);
    expect((await callTool(second, "list_notes")).result?.structuredContent?.notes).toEqual([]);
    // The role is per company too: admin of the first, member of the second.
    expect((await callTool(first, "list_company_members")).result?.isError).toBeFalsy();
    expect((await callTool(second, "list_company_members")).result?.isError).toBe(true);
  });

  it("gives nothing away when another user's cursor is used", async () => {
    const ayesha = await caller("Ayesha");
    const bilal = await caller("Bilal");
    const mine = [await createNote(ayesha, "One"), await createNote(ayesha, "Two"), await createNote(ayesha, "Three")];
    const page = await callTool(ayesha, "list_notes", { limit: 1 });
    const cursor = page.result?.structuredContent?.nextCursor;
    expect(cursor).toBeTypeOf("string");

    const stolen = JSON.stringify(await callTool(bilal, "list_notes", { cursor }));
    for (const id of mine) expect(stolen).not.toContain(id);
  });

  it("doesn't autocomplete another user's note IDs", async () => {
    const ayesha = await caller("Ayesha");
    const bilal = await caller("Bilal");
    const id = await createNote(ayesha, "Completed");
    const complete = (who: Caller) =>
      rpc(who, "completion/complete", {
        ref: { type: "ref/resource", uri: "note://{id}" },
        argument: { name: "id", value: id.slice(0, 4) },
      });
    expect(JSON.stringify(await complete(ayesha))).toContain(id);
    expect(JSON.stringify(await complete(bilal))).not.toContain(id);
  });

  it("marks everything that depends on the caller as private to them", async () => {
    const ayesha = await caller("Ayesha");
    const id = await createNote(ayesha, "Private cache");
    const list = await rpc(ayesha, "resources/list", {});
    const read = await rpc(ayesha, "resources/read", { uri: `note://${id}` }, `note://${id}`);
    expect(list.result).toMatchObject({ cacheScope: "private" });
    expect(read.result).toMatchObject({ cacheScope: "private" });
  });
});

describe("list_company_members", () => {
  // The same list, asked for through the browser session instead of the tool.
  it.each(["list-members", "get-full-organization", "list-invitations", "../organization/list-members"])(
    "can't be read around through /api/auth/organization/%s",
    async (path) => {
      const member = await signUp("Around");
      await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(member.userId).run();
      const response = await exports.default.fetch(
        new Request(`${base}/api/auth/organization/${path}`, { headers: { Cookie: member.cookie } }),
      );
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(member.email);
    },
  );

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
