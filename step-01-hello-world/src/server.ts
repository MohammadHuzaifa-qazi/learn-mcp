import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a brand-new MCP server with its tools registered.
 *
 * createMcpHandler calls this once for EVERY request, so no two requests
 * ever share an McpServer instance. Keep it free of module-level state:
 * anything that must outlive one request belongs in a store (KV, D1, Neon).
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  // ---- greet ---------------------------------------------------------------
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for one person by name. " +
        "Use this only to say hello; for the current time use get_time.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example 'Huzaifa'."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );

  // ---- get_time ------------------------------------------------------------
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time in an IANA timezone such as " +
        "'Asia/Karachi' or 'America/New_York'. Defaults to UTC when no " +
        "timezone is given. Does not convert between timezones or greet anyone.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("IANA timezone name, for example 'Asia/Karachi'. Defaults to 'UTC'."),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The timezone used."),
        iso: z.string().describe("The current instant in ISO 8601 (UTC)."),
        local: z.string().describe("The current date and time in that timezone, human readable."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false, // the answer changes every second
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      const now = new Date();

      let local: string;
      try {
        local = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // Intl throws a RangeError for unknown zones; return a recoverable tool error.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${tz}". Use an IANA name such as "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }

      const output = { timezone: tz, iso: now.toISOString(), local };
      return {
        content: [{ type: "text", text: `It is ${local} (${tz}).` }],
        structuredContent: output,
      };
    },
  );

  return server;
}
