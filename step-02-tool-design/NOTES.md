# Step 02 Notes: Designing Good Tools (Stockroom Account Notes)

**Live MCP URL:** https://learn-mcp-step-02.muhammadhuzaifa.workers.dev/mcp

## What This Server Does

A stateless remote MCP server on Cloudflare Workers (`learn-mcp-step-02`) backed by **Cloudflare Workers KV** (`NOTES` binding) that gives Stockroom's sales reps four well-designed account notes tools:

- **`list_notes`** (`readOnlyHint: true`, `destructiveHint: false`) — lists saved account note summaries (newest first) with optional `account`, `category`, `priority`, and `limit` (1–50) filters. Uses KV key metadata so listing avoids fetching full note bodies.
- **`get_note`** (`readOnlyHint: true`, `destructiveHint: false`) — fetches the full details (including `body` and `contactName`) of a single note by its ID (`note_<8 hex chars>`).
- **`create_note`** (`readOnlyHint: false`, `destructiveHint: false`) — validates and stores a new account note in Workers KV and returns both a human-readable confirmation and typed `structuredContent` with the generated ID.
- **`delete_note`** (`readOnlyHint: false`, `destructiveHint: true`) — permanently deletes a note by ID after confirming it exists, or returns a recoverable `isError: true` response pointing the model to `list_notes`.

## Why Workers KV Instead of In-Memory State

Cloudflare runs multiple stateless Worker copies across regions. Anything stored in a JavaScript variable inside the Worker disappears on the next request if a different isolate answers or the isolate recycles. Storing notes in the `NOTES` Workers KV namespace keeps notes alive across requests and copies (eventual consistency up to ~1 minute across regions is fine for notes; transactional business data moves to Postgres in Step 05).

## How Claude and ChatGPT Use Tool Annotations

- **`readOnlyHint: true`** (`list_notes`, `get_note`) tells the host the tool does not modify data, reducing permission friction and enabling safer auto-approval UX.
- **`destructiveHint: true`** (`delete_note`) warns the host that the call permanently removes data so it can prompt the user for explicit confirmation before running.
- **`idempotentHint`** and **`openWorldHint`** provide additional signals about retry safety and external side effects.

## Bad vs. Good Tool Design Comparison

- Deliberately bad tool example (not registered on the live server): [`src/bad-tool-example.ts`](src/bad-tool-example.ts)
- Side-by-side comparison explaining why the good toolset is called reliably: [`TOOL-DESIGN-COMPARISON.md`](TOOL-DESIGN-COMPARISON.md)

## How to Run, Check, Test, and Deploy

```bash
cd step-02-tool-design
npm install
npx wrangler kv namespace create NOTES   # already created and bound in wrangler.jsonc
npm run typecheck                        # wrangler types && tsc
npm test                                 # Vitest inside workerd
npm run dev                              # local server at http://localhost:8787/mcp
npm run deploy                           # live deploy to Cloudflare Workers
```

## Verification Summary

- `npm run typecheck`: passed (0 errors)
- `npm test`: 3/3 Vitest tests passed in `workerd` (annotations, KV create/list/filter/get/delete lifecycle, recoverable errors)
- Live `/mcp` endpoint verified via HTTP (`tools/list` and `list_notes` against live KV)
- Live testing verified in **Claude** (`claude.png`, `claude2.png`) and **ChatGPT** (`chatgpt.png`, `chatgpt2.png`, `chatgpt3.png`, `chatgpt4.png`) — including shared KV persistence where notes created in Claude appeared in ChatGPT's `list_notes` call

## Reflection

**Learned:** AI models never read server code — they pick tools only from names, descriptions, Zod schemas, and safety annotations, and storing notes in Cloudflare Workers KV keeps data shared across both Claude and ChatGPT.

**Hard:** At first Claude did not trigger the MCP tool on my prompt; I verified the live /mcp handshake, checked the connector setup, and tested all four tools plus missing-ID error handling across Claude and ChatGPT.

**Next on my own:** Read about MCP Resources and Prompts in the official MCP specification (modelcontextprotocol.io) before starting Step 03.
