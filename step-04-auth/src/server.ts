import {
  McpServer,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers, type CallerContext } from "./auth";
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
  type NoteOwnerScope,
} from "./notes";

export interface CreateServerOptions {
  /**
   * Called after a note is created or deleted so the module-level MCP handler
   * can emit `notifications/resources/list_changed` to open listen streams.
   */
  onNotesChanged?: () => void;
}

const companyMemberSchema = z.object({
  userId: z.string().describe("Unique user ID of the company member."),
  name: z.string().describe("Display name of the company member."),
  email: z.string().describe("Work email address of the company member."),
  role: z
    .enum(["admin", "member"])
    .describe("Current company role looked up in D1 ('admin' or 'member')."),
  joinedAt: z
    .string()
    .describe("ISO 8601 UTC timestamp when the member joined the company."),
});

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
          `Note "${id}" was not found in your account notes. It may belong to someone else, ` +
          `have been deleted, or never existed. Use list_notes to view your saved notes and their IDs.`,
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
          `Could not ${action} because the storage service is temporarily unavailable. ` +
          `Please try again shortly.`,
      },
    ],
  };
}

/**
 * Builds a fresh per-request MCP server bound to the verified `caller`.
 *
 * Tenant & user isolation guarantees:
 * - `caller.orgId` and `caller.userId` come solely from the verified OAuth JWT,
 *   and `caller.role` is re-read from D1 on every request.
 * - No tool, resource, or prompt accepts an organization ID or user ID as input.
 * - Every KV key is prefixed `org:<orgId>:user:<userId>:note:<noteId>`.
 */
export function createServer(
  env: Env,
  caller: CallerContext,
  options: CreateServerOptions = {},
): McpServer {
  const scope: NoteOwnerScope = {
    orgId: caller.orgId,
    userId: caller.userId,
  };

  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "1.0.0",
    },
    {
      instructions:
        `Signed-in Stockroom account notes server for company "${caller.orgName}". ` +
        `Notes are private to the signed-in user. Use list_notes to look up valid note IDs ` +
        `before calling get_note or delete_note. Company admins can also call list_company_members.`,
    },
  );

  // =========================================================================
  // 1. TOOLS (Model-controlled, scoped to verified caller)
  // =========================================================================

  // ---- list_notes ---------------------------------------------------------
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List the signed-in user's saved Stockroom customer account notes inside their company, " +
        "optionally filtered by account name, category, or priority. Returns note summaries " +
        "(ID, account, title, category, priority, contactName, createdAt) sorted newest first, " +
        "up to limit (default 20, max 50). Does not return full note bodies — use get_note with " +
        "a note ID to read the complete text. Does not create or delete notes.",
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
          .describe("Matching account note summaries owned by the signed-in user, newest first."),
        totalMatching: z
          .number()
          .int()
          .nonnegative()
          .describe("Total number of the user's stored notes matching the filters."),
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
        const all = await listNoteSummaries(env.NOTES, scope);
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
              ? "No account notes in your workspace matched the given filters."
              : "You have not saved any account notes yet.";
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
        return storageUnavailableError("list your account notes");
      }
    },
  );

  // ---- get_note -----------------------------------------------------------
  server.registerTool(
    "get_note",
    {
      title: "Get an account note",
      description:
        "Retrieve the full details of one of the signed-in user's Stockroom account notes by ID, " +
        "including the complete body text and contact name. If you only have an account name or " +
        "topic and not the note ID, list_notes returns the available IDs. Does not modify or delete notes.",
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
        const note = await readNote(env.NOTES, scope, id);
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
        "meeting summary, order detail, or follow-up reminder) scoped to the signed-in user " +
        "inside their company. Returns the saved note with its newly generated ID. Does not " +
        "update or delete existing notes.",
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
          .describe(
            "Urgency level for sales rep follow-up: low, normal, or high. Defaults to 'normal'.",
          ),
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
        await saveNote(env.NOTES, scope, note);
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
        "Permanently delete one of the signed-in user's Stockroom account notes by its ID. " +
        "This operation cannot be undone. If you do not have the note ID, list_notes returns " +
        "your current note IDs and titles. Does not create or modify notes.",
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
        const existing = await readNote(env.NOTES, scope, id);
        if (!existing) {
          return noteNotFoundError(id);
        }

        await removeNote(env.NOTES, scope, id);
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

  // ---- list_company_members (admin-only) ----------------------------------
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List all members and roles in the signed-in user's Stockroom company. " +
        "Restricted to company admins; returns a 403 Forbidden permission error when called " +
        "by a non-admin member. Does not accept a company ID argument (always uses the company " +
        "bound to the verified token) and does not modify memberships.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        organizationId: z.string().describe("ID of the signed-in user's company."),
        organizationName: z.string().describe("Display name of the signed-in user's company."),
        callerRole: z
          .enum(["admin", "member"])
          .describe("Verified live role of the caller in D1."),
        members: z
          .array(companyMemberSchema)
          .describe("Members belonging to the caller's company."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      if (caller.role !== "admin") {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text:
                `403 Forbidden: list_company_members requires the "admin" role in "${caller.orgName}", ` +
                `but your current role is "${caller.role}". Ask a company admin if you need the member roster.`,
            },
          ],
        };
      }

      try {
        const members = await listCompanyMembers(env.DB, caller.orgId);
        const output = {
          organizationId: caller.orgId,
          organizationName: caller.orgName,
          callerRole: caller.role,
          members,
        };
        const lines = members.map(
          (m) => `- ${m.name} <${m.email}> — role: ${m.role} (userId: ${m.userId})`,
        );

        return {
          content: [
            {
              type: "text",
              text:
                `Company "${caller.orgName}" (${members.length} ${members.length === 1 ? "member" : "members"}):\n` +
                lines.join("\n"),
            },
          ],
          structuredContent: output,
        };
      } catch {
        return storageUnavailableError("list company members");
      }
    },
  );

  // =========================================================================
  // 2. RESOURCES (Host / User-controlled, scoped to verified caller)
  // =========================================================================

  server.registerResource(
    "account-note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const summaries = await listNoteSummaries(env.NOTES, scope);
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
          const summaries = await listNoteSummaries(env.NOTES, scope);
          return summaries
            .map((note) => note.id)
            .filter((id) => id.startsWith(value));
        },
      },
    }),
    {
      title: "Account Note",
      description:
        "Read-only Stockroom customer account note owned by the signed-in user (note://{id}).",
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

      const note = await readNote(env.NOTES, scope, id);
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `Account note "${id}" was not found in your saved notes. Call resources/list or list_notes to see your available notes.`,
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
        "Prepare a concise manager summary of your saved Stockroom customer account notes, " +
        "optionally filtered by a tag (such as a category like 'call' or 'order', " +
        "a priority like 'high', or an account/topic keyword).",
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
        ? `Filter scope: focus on my account notes in "${caller.orgName}" matching the tag "${cleanedTag}" (matching category, priority, account name, or note text).`
        : `Filter scope: include all of my currently saved Stockroom account notes in "${caller.orgName}".`;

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
                `Prepare a concise manager summary of my Stockroom customer account notes.\n\n` +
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
