import { z } from "zod";

export const NOTE_CATEGORIES = [
  "call",
  "meeting",
  "follow_up",
  "order",
  "general",
] as const;

export const NOTE_PRIORITIES = ["low", "normal", "high"] as const;

export type NoteCategory = (typeof NOTE_CATEGORIES)[number];
export type NotePriority = (typeof NOTE_PRIORITIES)[number];

export const NOTE_ID_REGEX = /^note_[a-f0-9]{8}$/;
export const NOTE_KEY_PREFIX = "note:";

export const noteSummarySchema = z.object({
  id: z.string().describe("Unique note identifier, e.g. 'note_a1b2c3d4'."),
  account: z.string().describe("Customer or company account name."),
  title: z.string().describe("Short headline summarizing the note."),
  category: z.enum(NOTE_CATEGORIES).describe("Type of account note."),
  priority: z.enum(NOTE_PRIORITIES).describe("Urgency level for follow-up."),
  contactName: z
    .string()
    .optional()
    .describe("Optional customer contact name mentioned in the note."),
  createdAt: z.string().describe("ISO 8601 UTC timestamp when the note was created."),
});

export const noteSchema = noteSummarySchema.extend({
  body: z.string().describe("Full text body of the account note."),
});

export type NoteSummary = z.infer<typeof noteSummarySchema>;
export type Note = z.infer<typeof noteSchema>;

export function toKvKey(id: string): string {
  return `${NOTE_KEY_PREFIX}${id}`;
}

export function toNoteResourceUri(id: string): string {
  return `note://${id}`;
}

export function generateNoteId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `note_${hex}`;
}

export function isValidNoteId(id: string): boolean {
  return NOTE_ID_REGEX.test(id);
}

/**
 * Formats a full account note as clean plain text for both get_note tool
 * responses and note://{id} resource reads.
 */
export function formatNoteText(note: Note): string {
  const contactLine = note.contactName ? ` | Contact: ${note.contactName}` : "";
  return (
    `[${note.id}] ${note.account} — ${note.title}\n` +
    `Category: ${note.category} | Priority: ${note.priority}${contactLine} | Created: ${note.createdAt}\n\n` +
    note.body
  );
}

/**
 * Lists all stored notes from Workers KV using key metadata so list_notes and
 * resources/list avoid reading full note bodies unless a specific note is opened.
 */
export async function listNoteSummaries(kv: KVNamespace): Promise<NoteSummary[]> {
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;

  do {
    const page = await kv.list<NoteSummary>({
      prefix: NOTE_KEY_PREFIX,
      limit: 1000,
      cursor,
    });

    for (const key of page.keys) {
      if (key.metadata) {
        const parsed = noteSummarySchema.safeParse(key.metadata);
        if (parsed.success) {
          summaries.push(parsed.data);
          continue;
        }
      }
      // Fallback if a key was written without metadata.
      const raw = await kv.get(key.name, "json");
      const parsed = noteSchema.safeParse(raw);
      if (parsed.success) {
        const { body: _body, ...summary } = parsed.data;
        summaries.push(summary);
      }
    }

    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);

  // Most recent notes first.
  summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return summaries;
}

export async function readNote(kv: KVNamespace, id: string): Promise<Note | null> {
  const raw = await kv.get(toKvKey(id), "json");
  if (raw === null) {
    return null;
  }
  const parsed = noteSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function saveNote(kv: KVNamespace, note: Note): Promise<void> {
  const { body: _body, ...metadata } = note;
  await kv.put(toKvKey(note.id), JSON.stringify(note), { metadata });
}

export async function removeNote(kv: KVNamespace, id: string): Promise<void> {
  await kv.delete(toKvKey(id));
}
