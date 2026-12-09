import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Identity, isAdmin } from "../auth/identity";
import { toolError } from "./errors";

// The most members one call returns. A small distributor has a handful of
// staff; the cap keeps a large company's answer small enough for the model.
const MAX_MEMBERS = 100;

const Member = z.object({
  userId: z.string().describe("The member's user ID."),
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.string().describe("The member's role in the company: member or admin."),
  joinedAt: z.iso.datetime().describe("When they joined the company, as an ISO 8601 UTC timestamp."),
});

const ListCompanyMembersOutput = z.object({
  members: z.array(Member).describe(`The company's members, oldest first, at most ${MAX_MEMBERS}.`),
  truncated: z.boolean().describe(`True when the company has more than ${MAX_MEMBERS} members and only the first ones are listed.`),
});

// Admin-only. It is listed for everyone, so a member's model can explain why
// it can't be used, but the handler checks the role on every call: hiding a
// tool from a list would not stop anyone calling it by name.
export function registerListCompanyMembers(server: McpServer, identity: Identity): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description: `List the people in the signed-in user's company, with each person's name, email, role (member or admin) and join date. Only company admins can use this; for anyone else it returns a permission error. Returns at most ${MAX_MEMBERS} members.`,
      inputSchema: z.object({}),
      outputSchema: ListCompanyMembersOutput,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (!isAdmin(identity)) {
        // A clear 403-style error the model can relay, not a crash: it says
        // what was refused, why, and what the user can do.
        return toolError(
          `Forbidden (403): list_company_members is only for company admins, and your role in this company is ${identity.role}. Ask an admin of your company if you need the member list.`,
        );
      }

      let rows: Array<{ userId: string; name: string; email: string; role: string; joinedAt: number | string }>;
      try {
        // The company comes from the verified identity, never from input.
        const result = await env.AUTH_DB.prepare(
          `SELECT u.id AS userId, u.name, u.email, m.role, m.createdAt AS joinedAt
             FROM member m JOIN "user" u ON u.id = m.userId
            WHERE m.organizationId = ?
            ORDER BY m.createdAt
            LIMIT ?`,
        )
          .bind(identity.orgId, MAX_MEMBERS + 1)
          .all<{ userId: string; name: string; email: string; role: string; joinedAt: number | string }>();
        rows = result.results;
      } catch (error) {
        console.error(JSON.stringify({ tool: "list_company_members", event: "db_error", message: String(error) }));
        return toolError("The member list couldn't be read right now, so list_company_members couldn't finish. Try again in a moment.");
      }

      const members = rows.slice(0, MAX_MEMBERS).map((row) => ({
        userId: row.userId,
        name: row.name,
        email: row.email,
        role: row.role,
        joinedAt: new Date(row.joinedAt).toISOString(),
      }));
      const output = { members, truncated: rows.length > MAX_MEMBERS };
      return {
        content: [
          {
            type: "text",
            text: `${members.length} member${members.length === 1 ? "" : "s"}${output.truncated ? ` (first ${MAX_MEMBERS} shown)` : ""}: ${members
              .map((m) => `${m.name} (${m.role})`)
              .join(", ")}.`,
          },
        ],
        structuredContent: output,
      };
    },
  );
}
