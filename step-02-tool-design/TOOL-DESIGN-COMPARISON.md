# Bad vs. Good MCP Tool Design Comparison

In Step 02, we compared a deliberately badly designed tool ([`src/bad-tool-example.ts`](src/bad-tool-example.ts)) against our production Stockroom notes toolset ([`src/server.ts`](src/server.ts)).

The AI model **never reads your implementation code** — it decides which tool to call and what arguments to pass solely from the tool's **name**, **description**, **input schema**, and **annotations**.

---

## Side-by-Side Comparison

| Dimension | Bad Design (`do_note` in `src/bad-tool-example.ts`) | Good Design (`list_notes`, `get_note`, `create_note`, `delete_note` in `src/server.ts`) |
| --- | --- | --- |
| **Tool Name & Granularity** | One vague mega-tool: `do_note`. Mixes read, create, and delete behind a magic `action` string. | Four focused, self-explanatory tools: `list_notes`, `get_note`, `create_note`, `delete_note`. Read and write operations are strictly separated. |
| **Description** | Missing completely. The model must guess what `action` values exist (`"add"`? `"create"`? `"new"`? `"remove"`? `"delete"`?). | Every tool states **what it does**, **what it returns**, and **what it does not do** (pointing to sibling tools when another tool is a better fit). |
| **Input Schema (Zod)** | `action: z.string()`, `data: z.string().optional()`, `id: z.string().optional()` — no `.describe()`, no enums, no length limits. | Tight schemas with `.trim().min().max()`, `z.enum(...)` for `category` and `priority`, integer bounds on `limit` (1–50), and `.describe()` on every field. |
| **Safety Annotations** | Omitted. The host (Claude / ChatGPT) has to assume the worst case and prompt for permission on every single call — even simple reads. | Explicit `title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` on every tool. Read tools (`list_notes`, `get_note`) have `readOnlyHint: true`; `delete_note` has `destructiveHint: true`. |
| **Return Shape** | Bare `"ok"` (doesn't even return the created ID!) or raw stringified object, with no `outputSchema` or `structuredContent`. | Every tool returns a concise human-readable `content` summary **and** typed `structuredContent` validated against `outputSchema` (always including the note `id`). |
| **Error Handling** | Throws `new Error("ERR_MISSING")` or `new Error("bad action")`, which surfaces as an opaque server error. | Returns `{ isError: true, content: [...] }` with a plain-English explanation and a concrete next step (e.g., *"Note 'note_12345678' was not found. Call list_notes to see available note IDs."*). |
| **State Storage** | Module-level `memoryNotes` object in RAM. On Cloudflare Workers, the next request can land on a different Worker isolate and see an empty object. | Cloudflare Workers KV (`env.NOTES`), shared across every copy of the Worker. |

---

## Why the Good Version Gets Called Correctly Far More Often

1. **Zero guesswork on tool selection:** When a sales rep says *"Save a high-priority follow-up note for Karachi Foods — Ali wants a price list on Friday"*, the model immediately maps the intent to `create_note` instead of guessing whether `do_note` accepts `action: "create"` or `action: "save"`.
2. **Schema guardrails catch mistakes before execution:** Enums (`call | meeting | follow_up | order | general` and `low | normal | high`) constrain the model to valid values automatically, and `.describe()` tells the model exactly what goes into `account` vs `contactName` vs `title` vs `body`.
3. **Follow-up turns actually work:** Because `create_note` and `list_notes` always return structured `id` values (`note_a1b2c3d4`), the model can reliably pass that exact ID to `get_note` or `delete_note` in the next turn. With `"ok"`, follow-up actions break completely.
4. **Hosts can apply safe UX defaults:** Because read tools are separated and marked `readOnlyHint: true`, Claude and ChatGPT can treat reads as low-risk while showing a stronger confirmation prompt when `delete_note` (`destructiveHint: true`) is requested.
5. **Recoverable errors keep conversations on track:** If a rep asks to read or delete a note that doesn't exist, an actionable `isError: true` response lets the model self-correct by calling `list_notes` instead of stalling on `"ERR_MISSING"`.
