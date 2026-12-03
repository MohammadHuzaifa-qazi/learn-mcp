import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * DELIBERATELY BAD TOOL DESIGN EXAMPLE (NOT registered on the live server).
 *
 * Kept in its own file for the Step 02 before/after comparison
 * (see TOOL-DESIGN-COMPARISON.md). Do NOT import this into src/server.ts.
 *
 * Problems packed into this single tool:
 *  1. Vague name ("do_note") — does not say whether it reads, creates, or deletes.
 *  2. No description — the model has to guess what the tool does and when to call it.
 *  3. Combined read + write + delete in one tool — violates read/write separation
 *     and makes safe host permissions impossible.
 *  4. Loose, undocumented schema — freeform strings, no enums, no limits, no .describe().
 *  5. Missing annotations — no title, readOnlyHint, or destructiveHint.
 *  6. No outputSchema or structuredContent — returns bare untyped strings like "ok".
 *  7. Throws raw exceptions instead of returning recoverable isError tool results.
 *  8. Keeps data in module-level memory — vanishes across Cloudflare Worker copies.
 */
const memoryNotes: Record<string, Record<string, unknown>> = {};

export function registerBadToolExample(server: McpServer): void {
  server.registerTool(
    "do_note",
    {
      // No title, no description, no annotations, no outputSchema.
      inputSchema: z.object({
        action: z.string(),
        data: z.string().optional(),
        id: z.string().optional(),
      }),
    },
    async ({ action, data, id }) => {
      if (action === "add") {
        const newId = String(Math.random());
        memoryNotes[newId] = { data };
        // Bare confirmation without structured fields or clear identifier format.
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "remove") {
        if (!id || !memoryNotes[id]) {
          // Opaque exception instead of a recoverable MCP tool error.
          throw new Error("ERR_MISSING");
        }
        delete memoryNotes[id];
        return { content: [{ type: "text", text: "deleted" }] };
      }

      if (action === "get") {
        if (!id || !memoryNotes[id]) {
          throw new Error("ERR_MISSING");
        }
        return {
          content: [{ type: "text", text: JSON.stringify(memoryNotes[id]) }],
        };
      }

      throw new Error("bad action");
    },
  );
}
