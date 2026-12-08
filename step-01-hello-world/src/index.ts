import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Built once per isolate, when the Worker starts. The handler holds no request
// data: for every request it calls createServer to build a fresh McpServer,
// so nothing about one request can leak into another. The legacy option
// stays at its default ("stateless").
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
