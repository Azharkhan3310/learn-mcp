import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth/auth";
import { createServer } from "./server";

// Built once per isolate, when the Worker starts. Better Auth holds
// configuration only; users, sessions and tokens live in D1, never in this
// isolate's memory.
const auth = createAuth(env);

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
const handler = createMcpHandler(
  () => createServer({ onNotesChanged: () => handler.notify.resourcesChanged() }),
  { route: "/mcp" },
);

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Better Auth's own endpoints (sign-in, sign-up, /oauth2/*, /jwks) and the
    // OAuth discovery documents clients fetch after a 401:
    // /.well-known/oauth-protected-resource and
    // /.well-known/oauth-authorization-server.
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // Still open: README prompt 5 puts /mcp behind a token check.
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
