import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name, for example \"Asia/Karachi\" or \"America/New_York\". Leave it out to get the time in UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone the time is given in."),
  localTime: z.string().describe("The current date and time in that zone, in a readable form."),
  iso: z.string().describe("The current instant as an ISO 8601 UTC timestamp."),
});

// Intl throws a RangeError for a zone it doesn't know, which makes it a
// reliable validator without shipping a list of zones.
function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time, in UTC or in a given IANA time zone. Use this when the user asks what time or date it is, anywhere in the world. Convert a city to its IANA zone first (Lahore is \"Asia/Karachi\").",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: {
        readOnlyHint: true,
        // Not idempotent: the answer changes every time it is called.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";

      // A recoverable error the model can act on, instead of a thrown exception.
      if (!isValidTimeZone(timeZone)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${timeZone}" is not a known IANA time zone. Use a name like "Asia/Karachi" or "Europe/London", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const output = {
        timezone: timeZone,
        localTime: new Intl.DateTimeFormat("en-GB", {
          timeZone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now),
        iso: now.toISOString(),
      };

      return {
        content: [{ type: "text", text: `It is ${output.localTime} (${output.timezone}).` }],
        structuredContent: output,
      };
    },
  );
}
