import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { accessToken, base, signUp, withToken } from "./oauth";

// The /mcp front door: no token, a bad token, a token for another server,
// and a valid token whose identity reaches the tool handler.

const PROTOCOL_VERSION = "2026-07-28";

function mcpRequest(method: string, params: Record<string, unknown> = {}, name?: string): Request {
  const headers: Record<string, string> = {
    // Real clients always send Host; the MCP handler refuses a request without
    // one (its DNS-rebinding check).
    Host: new URL(base).host,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
  };
  if (name) headers["Mcp-Name"] = name;
  return new Request(`${base}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      // 2026-07-28: every request carries its own protocol envelope, since
      // there is no session or initialize call.
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

const whoamiRequest = () => mcpRequest("tools/call", { name: "whoami", arguments: {} }, "whoami");

type WhoamiBody = { result?: { structuredContent?: { userId: string; orgId: string; role: string } } };

describe("/mcp without a valid token", () => {
  it("answers 401 with WWW-Authenticate pointing to the protected-resource metadata", async () => {
    const response = await exports.default.fetch(whoamiRequest());
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metadataUrl).toBeDefined();

    // The URL in the challenge is where a client really finds our auth server.
    const metadata = await exports.default.fetch(new Request(metadataUrl!));
    expect(metadata.status).toBe(200);
    expect((await metadata.json<{ resource: string }>()).resource).toBe(`${base}/mcp`);
  });

  it("rejects a token that isn't one of ours", async () => {
    const response = await withToken(whoamiRequest(), "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.");
    expect(response.status).toBe(401);
  });

  it("rejects a valid token issued for a different resource", async () => {
    const user = await signUp("Audience");
    // A real token from our own auth server, correctly signed and unexpired,
    // but issued for another server: its audience is not this /mcp.
    const token = await accessToken(user, `${base}/other`);
    const claims = JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { aud: unknown };
    expect([claims.aud].flat()).not.toContain(`${base}/mcp`);

    const response = await withToken(whoamiRequest(), token);
    expect(response.status).toBe(401);
  });
});

describe("/mcp with a valid token", () => {
  it("gives tool handlers the user, the company from the token and the current role", async () => {
    const user = await signUp("Ayesha");
    const token = await accessToken(user);
    const response = await withToken(whoamiRequest(), token);
    expect(response.status).toBe(200);
    const body = await response.json<WhoamiBody>();
    expect(body.result?.structuredContent).toEqual({ userId: user.userId, orgId: user.orgId, role: "admin" });
  });

  it("uses the role in the database on every call, so a demotion applies at once", async () => {
    const user = await signUp("Bilal");
    const token = await accessToken(user);
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(user.userId).run();

    const body = await (await withToken(whoamiRequest(), token)).json<WhoamiBody>();
    expect(body.result?.structuredContent?.role).toBe("member");
  });

  it("refuses a user removed from the company, even with an unexpired token", async () => {
    const user = await signUp("Kamran");
    const token = await accessToken(user);
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(user.userId).run();

    const response = await withToken(whoamiRequest(), token);
    expect(response.status).toBe(403);
  });

  it("ignores a company passed as a tool argument", async () => {
    const user = await signUp("Sana");
    const token = await accessToken(user);
    const response = await withToken(
      mcpRequest("tools/call", { name: "whoami", arguments: { orgId: "someone-elses-company" } }, "whoami"),
      token,
    );
    const body = await response.json<WhoamiBody & { error?: unknown }>();
    // Either the call is rejected for the unknown argument, or the identity
    // still comes from the token. Never the argument.
    if (body.result?.structuredContent) {
      expect(body.result.structuredContent.orgId).toBe(user.orgId);
    }
  });
});
