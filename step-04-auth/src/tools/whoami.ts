import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Identity, Role } from "../auth/identity";

const WhoamiOutput = z.object({
  userId: z.string().describe("The signed-in user's ID."),
  orgId: z.string().describe("The ID of the company this connection is for, chosen when the user connected."),
  role: Role.describe("The user's current role in that company: member or admin."),
});

// Shows the identity every tool receives: the user and company from the
// verified token, and the role looked up in the database on this request.
// It takes no arguments: who is calling is never something the model says.
export function registerWhoami(server: McpServer, identity: Identity): void {
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show which user and company this connection is signed in as, and the user's current role (member or admin). Use it when the user asks who they are connected as, or which company their notes belong to.",
      inputSchema: z.object({}),
      outputSchema: WhoamiOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => ({
      content: [
        {
          type: "text",
          text: `Signed in as user ${identity.userId}, company ${identity.orgId}, role ${identity.role}.`,
        },
      ],
      structuredContent: { ...identity },
    }),
  );
}
