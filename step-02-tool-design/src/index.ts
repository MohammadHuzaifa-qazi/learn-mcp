import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      // Build a stateless MCP handler bound to this request's Worker env so every
      // request gets a fresh McpServer with access to the shared NOTES KV namespace.
      const mcpHandler = createMcpHandler(() => createServer(env), {
        route: "/mcp",
      });
      return mcpHandler(request, env, ctx);
    }

    if (url.pathname === "/") {
      return new Response(
        "learn-mcp-step-02 is running. Connect an MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
