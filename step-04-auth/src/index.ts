import { env } from "cloudflare:workers";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth, mcpResource } from "./auth/auth";
import { identityFromAuthInfo, resolveIdentity } from "./auth/identity";
import { createPages } from "./auth/pages";
import { createServer } from "./server";

// Built once per isolate, when the Worker starts. Better Auth holds
// configuration only; users, sessions and tokens live in D1, never in this
// isolate's memory.
const auth = createAuth(env);

// /sign-in, /select-company and /consent: the HTML pages of the OAuth flow.
const handlePage = createPages(auth, env);

// Built once per isolate, when the Worker starts. The handler holds no request
// data: for every request it calls createServer to build a fresh McpServer,
// so nothing about one request can leak into another. The legacy option
// stays at its default ("stateless").
//
// handler.notify publishes notifications/resources/list_changed on the
// handler's in-memory bus. Only clients holding a subscriptions/listen stream
// open on this same handler, in this same isolate, receive it. Enough for one
// dev server; reaching every isolate would need shared state (Durable
// Objects, step 11). The arrow reads `handler` only when a note changes,
// long after it has been assigned.
//
// The handler passes each request's authInfo (set below, after the token
// and membership checks) to the factory, so every server is built for one
// verified caller. With no identity, identityFromAuthInfo throws and nothing
// is served.
const handler = createMcpHandler(
  ({ authInfo }) =>
    createServer({
      identity: identityFromAuthInfo(authInfo),
      onNotesChanged: () => handler.notify.resourcesChanged(),
    }),
  {
    route: "/mcp",
    // No CORS headers. Claude and ChatGPT call /mcp from their own servers,
    // so no web page needs to; the default would allow every origin ("*").
    corsOptions: false,
  },
);

// /mcp only runs with a valid access token. requireMcpAuth checks the token's
// signature against our own signing keys, its issuer, its audience (it must
// have been issued for this server's /mcp, not another resource) and its
// expiry. With no token, or a bad one, it answers 401 with
//   WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp"
// which is how Claude and ChatGPT discover where to sign the user in.
const protectedMcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    // The token is valid; now, who is calling, for which company, with which
    // role? The role is read from D1 on every request.
    const result = await resolveIdentity(env.AUTH_DB, claims);
    if (!result.ok) {
      return forbidden(
        result.reason === "not_a_member"
          ? "You are no longer a member of the company this connection is for. Ask an admin to add you back, or reconnect and choose another company."
          : "This connection has no company. Disconnect and reconnect the server to choose one.",
      );
    }

    // Hand the verified identity to the MCP handler, which passes authInfo to
    // the server factory above; createServer gives it to every tool and
    // resource.
    return handler.fetch(request, {
      authInfo: {
        token: bearerToken(request),
        clientId: stringClaim(claims.azp) ?? stringClaim(claims.client_id) ?? "unknown",
        scopes: stringClaim(claims.scope)?.split(" ") ?? [],
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(mcpResource(env)),
        extra: { identity: result.identity },
      },
    });
  },
  { resource: mcpResource(env) },
);

export default {
  // Every path the Worker answers, in one place.
  async fetch(request) {
    const { pathname } = new URL(request.url);

    // The organization plugin also serves its own HTTP endpoints, and some let
    // any member read the company's member list, which only admins may see
    // here (list_company_members). Nothing calls them over HTTP, since our
    // pages call Better Auth directly, so they are closed to everyone.
    if (pathname.startsWith("/api/auth/organization/")) {
      return new Response("Not Found", { status: 404 });
    }

    // Better Auth's own endpoints (sign-in, sign-up, /oauth2/*, /jwks) and the
    // OAuth discovery documents clients fetch after a 401:
    // /.well-known/oauth-protected-resource and
    // /.well-known/oauth-authorization-server.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    if (pathname === "/mcp") {
      return protectedMcp(request);
    }

    const page = await handlePage(request);
    if (page) return page;

    return new Response("Not Found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

// A valid token whose user may not use this company: 403, not 401, because
// signing in again with the same account would not help.
function forbidden(message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: null, error: { code: -32003, message } },
    { status: 403 },
  );
}

// requireMcpAuth has already accepted the token, so it is there; we only need
// its value for authInfo. Accepts both the Bearer and DPoP schemes.
function bearerToken(request: Request): string {
  const header = request.headers.get("Authorization") ?? "";
  return header.replace(/^(Bearer|DPoP)\s+/i, "");
}

function stringClaim(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
