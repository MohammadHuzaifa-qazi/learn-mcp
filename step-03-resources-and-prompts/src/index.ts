import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

/**
 * Single module-level stateless MCP handler.
 *
 * Creating the handler once at module level lets all requests handled by this
 * Worker isolate share its in-memory ServerEventBus, so calling
 * `mcpHandler.notify.resourcesChanged()` from create_note or delete_note
 * delivers `notifications/resources/list_changed` to any open
 * `subscriptions/listen` stream on the same handler instance.
 *
 * The factory still creates a fresh McpServer per request, keeping business
 * state completely out of Worker memory (all notes live in env.NOTES KV).
 */
export const mcpHandler = createMcpHandler(
  () =>
    createServer(env, {
      onNotesChanged: () => mcpHandler.notify.resourcesChanged(),
    }),
  {
    route: "/mcp",
  },
);

export default {
  async fetch(request, workerEnv, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, workerEnv, ctx);
    }

    if (url.pathname === "/") {
      return new Response(
        "learn-mcp-step-03 is running. Connect an MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
