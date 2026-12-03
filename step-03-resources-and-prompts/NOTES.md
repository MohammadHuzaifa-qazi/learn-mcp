# Step 03 Notes: Resources and Prompts (The Other Two MCP Primitives)

**Live MCP URL:** https://learn-mcp-step-03.muhammadhuzaifa.workers.dev/mcp

## What I Built

Extended Stockroom's account notes MCP server (`learn-mcp-step-03`, backed by its own dedicated Cloudflare Workers KV namespace `learn-mcp-step-03-notes` bound as `env.NOTES`) so the same account notes data is exposed through **all three MCP primitives**:

1. **Tools (Model-controlled):** `list_notes`, `get_note`, `create_note`, and `delete_note` (carried forward from Step 02 with tight Zod 4 schemas, `outputSchema` + `structuredContent`, safety annotations, and recoverable errors).
2. **Resources (Host / User-controlled):** A dynamic resource template `note://{id}` (`account-note`) that:
   - Lists every saved note via `resources/list` using KV key metadata (fast listing without reading every body), with URIs like `note://note_a1b2c3d4`, human-friendly titles, descriptions, and `mimeType: "text/plain"`.
   - Returns the full formatted note text via `resources/read` (and throws a standard MCP `ResourceNotFoundError` / `-32602` with `data.uri` for invalid or missing IDs).
   - Emits `notifications/resources/list_changed` through the module-level handler's `mcpHandler.notify.resourcesChanged()` control whenever `create_note` or `delete_note` modifies KV.
3. **Prompt (User-controlled):** One reusable prompt, `summarize_notes`, with an optional string `tag` argument. It returns a structured user message instructing the model to gather relevant notes using `list_notes`, `get_note`, and any attached `note://{id}` resources and organize them into a manager digest.

---

## The Three MCP Primitives & Who Controls Each

| Primitive | What it is | Controlled by | Example in this server |
| --- | --- | --- | --- |
| **Tool** | Executable action (read or write, may have side effects) | **Model** (AI decides when to call it and picks arguments) | `list_notes`, `get_note`, `create_note`, `delete_note` |
| **Resource** | Read-only data at a fixed URI | **Host app / User** (user or app chooses which context to attach) | `note://{id}` (`note://note_a1b2c3d4`) |
| **Prompt** | Named message template with string arguments | **User** (person picks it from a slash menu or picker) | `summarize_notes` (optional `tag`) |

---

## Why `notifications/resources/list_changed` Only Reaches Open Streams on the Same Handler

In `src/index.ts`, `mcpHandler` is created once at module level using `createMcpHandler(...)` from `agents/mcp/server`. Internally, `createMcpHandler` owns an **in-process `InMemoryServerEventBus`** and a `subscriptions/listen` router:

- When a client opens a `subscriptions/listen` SSE stream requesting `resourcesListChanged: true`, that stream registers a listener on this isolate's in-memory bus.
- When `create_note` or `delete_note` succeeds, it calls `mcpHandler.notify.resourcesChanged()`, which publishes `resources_list_changed` to **that same handler's in-memory bus**.
- Because Cloudflare Workers runs statelessly across many edge isolates (and isolates recycle between bursts of traffic), an in-memory bus only reaches clients whose `subscriptions/listen` HTTP stream is currently open on the **exact same Worker isolate / handler instance**.
- **Why this is fine for Step 03:** This step demonstrates the MCP list-changed notification contract and local streaming mechanics without adding cross-isolate pub/sub infrastructure. Clients can always call `resources/list` on demand, and durable cross-connection state/event fan-out is introduced properly later in the bootcamp (Durable Objects in Step 11, Events in Step 15).

### Watching the Notification Live Locally (`npm run dev` + two `curl` commands)

Start the local Worker:

```bash
cd step-03-resources-and-prompts
npm run dev
```

**Terminal 1 — hold a `subscriptions/listen` SSE stream open (2026-07-28 envelope):**

```bash
curl -N -X POST http://127.0.0.1:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: text/event-stream, application/json" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  -d '{"jsonrpc":"2.0","id":"sub-1","method":"subscriptions/listen","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},"notifications":{"resourcesListChanged":true}}}'
```

You immediately see the acknowledgment event:

```text
event: message
data: {"jsonrpc":"2.0","method":"notifications/subscriptions/acknowledged","params":{"notifications":{"resourcesListChanged":true},"_meta":{"io.modelcontextprotocol/subscriptionId":"sub-1"}}}
```

**Terminal 2 — while Terminal 1 is still open, create a note:**

```bash
curl -X POST http://127.0.0.1:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"create_note","arguments":{"account":"Karachi Foods","title":"Live stream test","body":"Testing notifications/resources/list_changed over subscriptions/listen.","category":"call","priority":"high"}}}'
```

**Observed live in Terminal 1:**

```text
event: message
data: {"jsonrpc":"2.0","method":"notifications/resources/list_changed","params":{"_meta":{"io.modelcontextprotocol/subscriptionId":"sub-1"}}}
```

---

## Why MCP Prompts Are Rarely Used Today vs. Skills Served Over MCP (Step 10)

MCP Prompts remain part of the specification, but in practice few production servers rely on them. Modern MCP apps increasingly ship reusable procedures as **Skills over MCP (`skill://` resources)** instead (covered in Step 10):

| Aspect | MCP Prompt (Step 03) | Skill Served Over MCP (Step 10) |
| --- | --- | --- |
| **Who picks it** | **The user** must remember it exists and explicitly trigger it from a slash menu or prompt picker. | **The model** discovers and selects the relevant skill automatically when the user's request matches its description. |
| **When it loads** | Only at the moment the user clicks/invokes the prompt (usually to start a turn); it cannot kick in automatically mid-workflow. | **On demand (progressive disclosure)** — the model reads the `skill://` resource only when needed, keeping context clean until the procedure actually applies. |
| **Why skills work better across clients** | Client UI support for MCP prompts is uneven (many clients hide prompts or omit a slash picker altogether, and prompt args are string-only). | Skills build on standard `resources/read` (and/or simple discovery tools) and plain Markdown instructions, so they work consistently across hosts and can also carry multi-step playbooks, checklists, and per-company policies. |

---

## Tool, Resource, or Prompt? — Full Server Review

| Feature | Current Primitive | Why it fits here | Should it move? |
| --- | --- | --- | --- |
| `create_note` | **Tool** | Mutates state (writes to KV) with validated structured inputs and returns a generated ID. Only tools handle side effects. | **Keep as tool.** |
| `delete_note` | **Tool** | Destructive side effect (`destructiveHint: true`) that permanently deletes a KV record. | **Keep as tool.** |
| `list_notes` | **Tool** | Accepts dynamic model-chosen filters (`account`, `category`, `priority`, `limit`) and returns structured summaries. Models need this to search/filter on demand. | **Keep as tool.** |
| `get_note` | **Tool** | Lets the model fetch a single note's full body dynamically mid-conversation after searching with `list_notes`, even in clients that don't expose resources to the model automatically. | **Keep as tool** alongside `note://{id}` so both model-driven lookup and user-driven attachment work cleanly. |
| `note://{id}` (`account-note`) | **Resource Template** | Read-only reference data with a stable URI that sales reps can browse and deliberately attach to a chat as context. | **Keep as resource.** (Also lays the groundwork for `ui://` widgets in Step 09 and `skill://` skills in Step 10.) |
| `summarize_notes` | **Prompt** | A repeatable manager workflow ("summarize the week's notes, optionally for a tag") with no side effects — a good demonstration of the prompt primitive in Step 03. | **In production / Step 10+, move reusable summary & reporting playbooks to a Skill (`skill://`)** so managers can just ask in plain English without hunting for a slash command, and so it works identically in clients without prompt pickers. |

---

## Verification & Client Support Status

- **Typecheck (`npm run typecheck`):** Passed with 0 errors (`wrangler types && tsc`).
- **Automated Tests (`npm test`):** 4/4 Vitest tests passed in the real Cloudflare Workers (`workerd`) runtime:
  - Tool listing & safety annotations (`tools/list`)
  - Resource template (`resources/templates/list`), dynamic listing (`resources/list`), reading (`resources/read`), missing/invalid URI errors (`-32602` with `data.uri`), and cleanup after delete
  - Prompt listing (`prompts/list`) and expansion (`prompts/get`) with and without `tag`
  - Live `notifications/resources/list_changed` delivery on `create_note` and `delete_note` over `subscriptions/listen`
- **Local `wrangler dev` + 2-`curl` stream check:** Verified `notifications/subscriptions/acknowledged` followed by live `notifications/resources/list_changed` when `create_note` ran.
- **Live Deployment Verification:** Deployed to `https://learn-mcp-step-03.muhammadhuzaifa.workers.dev/mcp` and verified `initialize` (`resources.listChanged: true`, `prompts.listChanged: true`, `tools.listChanged: true`), `resources/list`, `resources/templates/list`, and `prompts/list`.
- **Claude (`claude.png`, `claude2.png`):** Both MCP Resources and MCP Prompts work natively with the live custom connector:
  - `claude.png`: Attached the saved note resource (`Karachi Foods — Bulk flour price list due Friday`, URI `note://note_b1bd3486`) directly into chat and verified Claude read its full metadata and body without calling any tool.
  - `claude2.png`: Invoked the `summarize_notes` MCP prompt; Claude called the `learn-mcp-step-03` integration tools and returned the structured Manager Summary citing `[note_b1bd3486]`.
- **ChatGPT (`chatgpt.png`):** Connected as a custom MCP server (`learn-mcp-step-03`). Today, ChatGPT exposes MCP **tools** (`list_notes`, `get_note`, `create_note`, `delete_note`) in chat, but does **not** expose a manual MCP resource attachment picker (`note://{id}`) or MCP prompt slash menu (`summarize_notes`). Keeping the read tools alongside the resource/prompt ensures a clean fallback: `chatgpt.png` confirms ChatGPT retrieves and summarizes the same KV-backed Karachi Foods note created in Claude.
- **MCP Inspector (`inspector.png`):** Verified direct `resources/read` of `note://note_b1bd3486` (`text/plain`) against the live deployed Worker over Streamable HTTP.

---

## How to Run & Deploy Locally

```bash
cd step-03-resources-and-prompts
npx --yes npm@11 install
npm run typecheck
npm test
npm run dev       # local Worker at http://127.0.0.1:8787/mcp
npm run deploy    # deploys learn-mcp-step-03 to Cloudflare Workers
```

---

## Reflection

- **Learned:** I learned the difference between MCP tools (chosen by the model), resources (`note://{id}` attached by the user), and prompts (`summarize_notes` triggered by the user), plus how `list_changed` notifications work.
- **Hard:** At first I could not find resources in Claude and saw that ChatGPT does not show MCP resources or prompts yet; I fixed this by refreshing the connector in Claude, testing fallback tools in ChatGPT, and verifying `note://note_b1bd3486` directly in the MCP Inspector.
- **Next on my own:** Next I want to study how Better Auth and D1 work for Step 04 and read about how Skills over MCP (`skill://`) replace prompts in Step 10.
