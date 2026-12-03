import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  formatNoteText,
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
  toNoteResourceUri,
  type Note,
} from "./notes";

export interface CreateServerOptions {
  /**
   * Called after a note is created or deleted so the module-level MCP handler
   * can emit `notifications/resources/list_changed` to open listen streams.
   */
  onNotesChanged?: () => void;
}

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
 * Builds a brand-new MCP server exposing Stockroom's account notes through all
 * three MCP primitives:
 *   - Tools (model-controlled): list_notes, get_note, create_note, delete_note
 *   - Resources (host/user-controlled): note://{id} resource template + dynamic list
 *   - Prompt (user-controlled): summarize_notes (optional tag argument)
 *
 * Called once per request so no business state is ever kept in Worker memory.
 */
export function createServer(
  env: Env,
  options: CreateServerOptions = {},
): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-03",
      version: "1.0.0",
    },
    {
      instructions:
        "Stockroom account notes server. Use list_notes before calling get_note or delete_note " +
        "so you always pass a valid note ID. Saved notes are also published as note://{id} resources.",
    },
  );

  // =========================================================================
  // 1. TOOLS (Model-controlled)
  // =========================================================================

  // ---- list_notes ---------------------------------------------------------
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

  // ---- get_note -----------------------------------------------------------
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

        return {
          content: [{ type: "text", text: formatNoteText(note) }],
          structuredContent: { note },
        };
      } catch {
        return storageUnavailableError(`read note "${id}"`);
      }
    },
  );

  // ---- create_note --------------------------------------------------------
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
        // Notify open subscriptions/listen streams that resources/list has changed.
        options.onNotesChanged?.();

        const contactPart = note.contactName ? ` (contact: ${note.contactName})` : "";
        return {
          content: [
            {
              type: "text",
              text:
                `Created note ${note.id} for ${note.account}${contactPart}: ` +
                `"${note.title}" [${note.category}, ${note.priority} priority]. ` +
                `Resource URI: ${toNoteResourceUri(note.id)}.`,
            },
          ],
          structuredContent: { note },
        };
      } catch {
        return storageUnavailableError("save the new account note");
      }
    },
  );

  // ---- delete_note --------------------------------------------------------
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
        // Notify open subscriptions/listen streams that resources/list has changed.
        options.onNotesChanged?.();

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

  // =========================================================================
  // 2. RESOURCES (Host / User-controlled)
  // =========================================================================

  server.registerResource(
    "account-note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const summaries = await listNoteSummaries(env.NOTES);
        return {
          resources: summaries.map((note) => {
            const contactPart = note.contactName
              ? `, contact: ${note.contactName}`
              : "";
            return {
              uri: toNoteResourceUri(note.id),
              name: `${note.account} — ${note.title}`,
              title: `${note.account}: ${note.title}`,
              description: `${note.category} note (${note.priority} priority${contactPart}) created ${note.createdAt}`,
              mimeType: "text/plain",
            };
          }),
        };
      },
      complete: {
        id: async (value) => {
          const summaries = await listNoteSummaries(env.NOTES);
          return summaries
            .map((note) => note.id)
            .filter((id) => id.startsWith(value));
        },
      },
    }),
    {
      title: "Account Note",
      description:
        "Read-only Stockroom customer account note addressed by its ID (note://{id}).",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const id = typeof rawId === "string" ? rawId.trim() : "";

      if (!isValidNoteId(id)) {
        throw new ResourceNotFoundError(
          uri.href,
          `Invalid note resource URI "${uri.href}". Expected note://<note_id> such as note://note_a1b2c3d4.`,
        );
      }

      const note = await readNote(env.NOTES, id);
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Account note "${id}" was not found. Call resources/list or list_notes to see available notes.`,
        );
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: formatNoteText(note),
          },
        ],
      };
    },
  );

  // =========================================================================
  // 3. PROMPTS (User-controlled)
  // =========================================================================

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize account notes",
      description:
        "Prepare a concise manager summary of Stockroom's saved customer account notes, " +
        "optionally filtered by a tag (such as a category like 'call' or 'order', " +
        "a priority like 'high', or an account/topic keyword).",
      // MCP prompt arguments are strings only; wrap in z.object(...) per SDK v2.
      argsSchema: z.object({
        tag: z
          .string()
          .optional()
          .describe(
            "Optional tag to filter by: a category (call, meeting, follow_up, order, general), " +
              "a priority (high, normal, low), or an account/topic keyword.",
          ),
      }),
    },
    ({ tag }) => {
      const cleanedTag = tag?.trim();
      const scopeLine = cleanedTag
        ? `Filter scope: focus on account notes matching the tag "${cleanedTag}" (matching category, priority, account name, or note text).`
        : "Filter scope: include all currently saved Stockroom account notes.";

      return {
        description: cleanedTag
          ? `Manager digest of Stockroom account notes matching "${cleanedTag}".`
          : "Manager digest of all Stockroom account notes.",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text:
                `Prepare a concise manager summary of Stockroom's customer account notes.\n\n` +
                `${scopeLine}\n\n` +
                `How to gather the notes:\n` +
                `1. Call list_notes (and inspect any attached note://{id} resources) to find the relevant account notes.\n` +
                `2. For every relevant note whose full text is not already attached as a note://{id} resource, fetch the full note using get_note (or read its note://{id} resource).\n` +
                `3. Organize the summary into three short sections:\n` +
                `   - Key Updates by Account (cite each note ID)\n` +
                `   - High-Priority Follow-ups and Deadlines\n` +
                `   - Recommended Next Actions\n\n` +
                `If no notes match, say so clearly instead of inventing details.`,
            },
          },
        ],
      };
    },
  );

  return server;
}
