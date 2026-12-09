import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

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
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
