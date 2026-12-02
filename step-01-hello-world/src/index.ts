import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created ONCE, when the Worker starts. We pass the factory (createServer),
// not a server instance, so the handler builds a fresh McpServer per request.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    if (url.pathname === "/") {
      return new Response(
        "learn-mcp-step-01 is running. Connect an MCP client to /mcp.\n",
        { headers: { "content-type": "text/plain; charset=utf-8" } },
      );
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
