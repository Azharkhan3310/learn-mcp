import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime } from "./tools/get-time";
import { registerGreet } from "./tools/greet";

// The factory the handler calls on every request. It must build a new server
// each time: a server created at module level would be shared by every
// concurrent request in the isolate.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
