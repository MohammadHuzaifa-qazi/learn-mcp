# Step 01 Notes: Hello World Remote MCP Server.

**Live MCP URL:** https://learn-mcp-step-01.muhammadhuzaifa.workers.dev/mcp

## What This Server Does

A minimal, stateless remote MCP server running on Cloudflare Workers (`learn-mcp-step-01`) over Streamable HTTP at `/mcp`, built with `createMcpHandler` (`agents/mcp/server`), MCP SDK v2 (`@modelcontextprotocol/server`), TypeScript 7, and Zod 4.

- **`greet`** — takes a required `name` string (1–100 chars) and returns a friendly Stockroom greeting (`text` + `structuredContent`).
- **`get_time`** — takes an optional IANA `timezone` (defaults to `UTC`) and returns the current time, or a recoverable MCP error (`isError: true`) for invalid timezones.

`createMcpHandler` is created once at module level in `src/index.ts` and calls `createServer()` (`src/server.ts`) on every request so no request state is shared in memory.

## How to Run Locally

```bash
cd step-01-hello-world
npm install
npm run dev
```

The local Worker runs at `http://localhost:8787` with the MCP endpoint at `http://localhost:8787/mcp`.

To inspect tools interactively with the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

Select **Streamable HTTP** and connect to `http://localhost:8787/mcp`.

## How to Type-Check and Test

```bash
npm run typecheck   # runs wrangler types && tsc (noEmit)
npm test            # runs Vitest in the Workers runtime (workerd)
```

`test/stateless.test.ts` verifies:
- `tools/list` exposes `greet` and `get_time`
- 20 concurrent `greet` calls each receive their own name without cross-request leakage
- Invalid timezones return a recoverable `isError: true` response

## How to Deploy

```bash
npx wrangler login
npm run deploy
```

## Verification Summary

- `npm run typecheck`: passed
- `npm test`: 3/3 tests passed (including 20 concurrent `greet` calls)
- Live `/mcp` URL verified via HTTP requests, **Claude** (`claude.png`), and **ChatGPT** (`chatgpt.png`)
