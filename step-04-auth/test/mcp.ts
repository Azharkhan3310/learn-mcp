import { base } from "./oauth";

// Test helper: builds one MCP request the way a 2026-07-28 client sends it.
// There is no session and no initialize call, so every request carries its
// own protocol envelope in `_meta`.

const PROTOCOL_VERSION = "2026-07-28";

let nextId = 1;

export type McpRequestOptions = {
  // The tool, prompt or resource being used, sent as the Mcp-Name header.
  name?: string;
  // Extra headers, for tests about a particular header.
  headers?: Record<string, string>;
};

export function mcpRequest(
  method: string,
  params: Record<string, unknown> = {},
  { name, headers = {} }: McpRequestOptions = {},
): Request {
  return new Request(`${base}/mcp`, {
    method: "POST",
    headers: {
      // Real clients always send Host; the MCP handler refuses a request
      // without one (its DNS-rebinding check).
      Host: new URL(base).host,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      ...(name && { "Mcp-Name": name }),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
      method,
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

export function toolRequest(name: string, args: Record<string, unknown> = {}): Request {
  return mcpRequest("tools/call", { name, arguments: args }, { name });
}
