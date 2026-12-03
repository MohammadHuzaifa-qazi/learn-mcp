import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  generateNoteId,
  isValidNoteId,
  listNoteSummaries,
  NOTE_CATEGORIES,
  NOTE_PRIORITIES,
  noteSchema,
  noteSummarySchema,
  readNote,
  removeNote,
  saveNote,
  type Note,
} from "./notes";

function invalidNoteIdError(id: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Invalid note ID "${id}". Note IDs start with "note_" followed by 8 lowercase ` +
          `hex characters (for example "note_a1b2c3d4"). Use list_notes to see valid note IDs.`,
      },
    ],
  };
}

function noteNotFoundError(id: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Note "${id}" was not found. It may have been deleted or never existed. ` +
          `Use list_notes to view currently saved account notes and their IDs.`,
      },
    ],
  };
}

function storageUnavailableError(action: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text:
          `Could not ${action} because the NOTES storage service is temporarily unavailable. ` +
          `Please try again shortly.`,
      },
    ],
  };
}

/**
 * Builds a brand-new MCP server with Stockroom's account notes toolset.
 *
 * Called once per request so no state is ever kept in the Worker's memory.
 * All notes are stored in the shared Cloudflare Workers KV namespace (env.NOTES).
 */
export function createServer(env: Env): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "1.0.0",
  });

  // ---- list_notes ----------------------------------------------------------
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved Stockroom customer account notes, optionally filtered by account name, " +
        "category, or priority. Returns note summaries (ID, account, title, category, priority, " +
        "contactName, createdAt) sorted newest first, up to limit (default 20, max 50). " +
        "Does not return full note bodies — use get_note with a note ID to read the complete text. " +
        "Does not create or delete notes.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .optional()
          .describe(
            "Optional case-insensitive substring filter on the customer account name, " +
              "for example 'Karachi Foods'. Omit to include all accounts.",
          ),
        category: z
          .enum(NOTE_CATEGORIES)
          .optional()
          .describe(
            "Optional filter by note category: call, meeting, follow_up, order, or general.",
          ),
        priority: z
          .enum(NOTE_PRIORITIES)
          .optional()
          .describe("Optional filter by follow-up priority: low, normal, or high."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .default(20)
          .describe("Maximum number of notes to return (1 to 50). Defaults to 20."),
      }),
      outputSchema: z.object({
        notes: z
          .array(noteSummarySchema)
          .describe("Matching account note summaries, sorted newest first."),
        totalMatching: z
          .number()
          .int()
          .nonnegative()
          .describe("Total number of stored notes matching the filters."),
        returned: z
          .number()
          .int()
          .nonnegative()
          .describe("Number of notes returned in this page."),
        truncated: z
          .boolean()
          .describe("True when more matching notes exist beyond the requested limit."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ account, category, priority, limit }) => {
      try {
        const all = await listNoteSummaries(env.NOTES);
        const accountFilter = account?.toLowerCase();

        const filtered = all.filter((note) => {
          if (accountFilter && !note.account.toLowerCase().includes(accountFilter)) {
            return false;
          }
          if (category && note.category !== category) {
            return false;
          }
          if (priority && note.priority !== priority) {
            return false;
          }
          return true;
        });

        const page = filtered.slice(0, limit);
        const truncated = filtered.length > page.length;
        const output = {
          notes: page,
          totalMatching: filtered.length,
          returned: page.length,
          truncated,
        };

        let summaryText: string;
        if (page.length === 0) {
          summaryText =
            account || category || priority
              ? "No account notes matched the given filters."
              : "No account notes have been saved yet.";
        } else {
          const lines = page.map(
            (n) =>
              `- [${n.id}] ${n.account}: ${n.title} (${n.category}, ${n.priority} priority)`,
          );
          const header = truncated
            ? `Showing ${page.length} of ${filtered.length} matching account notes (newest first). Narrow your filters to see others:`
            : `Found ${page.length} account ${page.length === 1 ? "note" : "notes"} (newest first):`;
          summaryText = `${header}\n${lines.join("\n")}`;
        }

        return {
          content: [{ type: "text", text: summaryText }],
          structuredContent: output,
        };
      } catch {
        return storageUnavailableError("list account notes");
      }
    },
  );

  // ---- get_note ------------------------------------------------------------
  server.registerTool(
    "get_note",
    {
      title: "Get an account note",
      description:
        "Retrieve the full details of a single Stockroom account note by its ID, including " +
        "the complete body text and contact name. If you only have an account name or topic " +
        "and not the note ID, list_notes returns the available IDs. Does not modify or delete notes.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe(
            "Unique note ID returned by list_notes or create_note, for example 'note_a1b2c3d4'.",
          ),
      }),
      outputSchema: z.object({
        note: noteSchema.describe("The complete account note record."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      if (!isValidNoteId(id)) {
        return invalidNoteIdError(id);
      }

      try {
        const note = await readNote(env.NOTES, id);
        if (!note) {
          return noteNotFoundError(id);
        }

        const contactLine = note.contactName ? ` | Contact: ${note.contactName}` : "";
        const text =
          `[${note.id}] ${note.account} — ${note.title}\n` +
          `Category: ${note.category} | Priority: ${note.priority}${contactLine} | Created: ${note.createdAt}\n\n` +
          note.body;

        return {
          content: [{ type: "text", text }],
          structuredContent: { note },
        };
      } catch {
        return storageUnavailableError(`read note "${id}"`);
      }
    },
  );

  // ---- create_note ---------------------------------------------------------
  server.registerTool(
    "create_note",
    {
      title: "Create an account note",
      description:
        "Create and save a new Stockroom customer account note (such as a sales call log, " +
        "meeting summary, order detail, or follow-up reminder) in shared storage. Returns the " +
        "saved note along with its newly generated ID. Use this only for new notes; to read " +
        "existing notes use list_notes or get_note, and to remove one use delete_note.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe("Customer or company account name, for example 'Karachi Foods'."),
        title: z
          .string()
          .trim()
          .min(1)
          .max(160)
          .describe(
            "Short summary headline for the note, for example 'Price list requested for Friday'.",
          ),
        body: z
          .string()
          .trim()
          .min(1)
          .max(4000)
          .describe("Full details of the interaction, commitments, or follow-up context."),
        category: z
          .enum(NOTE_CATEGORIES)
          .default("general")
          .describe(
            "Type of account note: call, meeting, follow_up, order, or general. Defaults to 'general'.",
          ),
        priority: z
          .enum(NOTE_PRIORITIES)
          .default("normal")
          .describe("Urgency level for sales rep follow-up: low, normal, or high. Defaults to 'normal'."),
        contactName: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional name of the customer contact spoken with, for example 'Ali'."),
      }),
      outputSchema: z.object({
        note: noteSchema.describe("The newly saved account note including its generated ID."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, title, body, category, priority, contactName }) => {
      const note: Note = {
        id: generateNoteId(),
        account,
        title,
        body,
        category,
        priority,
        ...(contactName !== undefined ? { contactName } : {}),
        createdAt: new Date().toISOString(),
      };

      try {
        await saveNote(env.NOTES, note);
        const contactPart = note.contactName ? ` (contact: ${note.contactName})` : "";
        return {
          content: [
            {
              type: "text",
              text:
                `Created note ${note.id} for ${note.account}${contactPart}: ` +
                `"${note.title}" [${note.category}, ${note.priority} priority].`,
            },
          ],
          structuredContent: { note },
        };
      } catch {
        return storageUnavailableError("save the new account note");
      }
    },
  );

  // ---- delete_note ---------------------------------------------------------
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete a single Stockroom account note by its ID. This operation " +
        "cannot be undone. If you do not have the note ID, list_notes returns the current " +
        "note IDs and titles. Does not create or modify notes.",
      inputSchema: z.object({
        id: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe(
            "Unique ID of the account note to permanently delete, for example 'note_a1b2c3d4'.",
          ),
      }),
      outputSchema: z.object({
        deleted: z.literal(true).describe("Confirms that the note was deleted."),
        id: z.string().describe("ID of the deleted note."),
        account: z.string().describe("Account name of the deleted note."),
        title: z.string().describe("Headline title of the deleted note."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      if (!isValidNoteId(id)) {
        return invalidNoteIdError(id);
      }

      try {
        const existing = await readNote(env.NOTES, id);
        if (!existing) {
          return noteNotFoundError(id);
        }

        await removeNote(env.NOTES, id);
        const output = {
          deleted: true as const,
          id: existing.id,
          account: existing.account,
          title: existing.title,
        };

        return {
          content: [
            {
              type: "text",
              text: `Deleted note ${existing.id} (${existing.account}: "${existing.title}").`,
            },
          ],
          structuredContent: output,
        };
      } catch {
        return storageUnavailableError(`delete note "${id}"`);
      }
    },
  );

  return server;
}
