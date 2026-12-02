import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

/** Sends one JSON-RPC message to /mcp, the way an MCP client does over Streamable HTTP. */
async function mcp(body: unknown): Promise<any> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        // Real clients always send Host; the handler rejects requests without it.
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);

  const text = await response.text();
  // The reply is either plain JSON or a single SSE event ("data: {...}").
  const json = response.headers.get("content-type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => line.slice("data: ".length))
        .join("")
    : text;
  // any: the shape is checked by the assertions in each test.
  return JSON.parse(json);
}

function callGreet(id: number, name: string) {
  return mcp({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "greet", arguments: { name } },
  });
}

describe("learn-mcp-step-01", () => {
  it("lists the greet and get_time tools", async () => {
    const reply = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const names = reply.result.tools.map((tool: { name: string }) => tool.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
  });

  it("keeps no state between requests: 20 concurrent greets each get their own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `User-${i + 1}`);

    // Fire all 20 at once, so they overlap inside the Worker.
    const replies = await Promise.all(names.map((name, i) => callGreet(i + 1, name)));

    replies.forEach((reply, i) => {
      const expected = `Hello, ${names[i]}! Welcome to Stockroom.`;
      expect(reply.id).toBe(i + 1);
      expect(reply.result.isError).toBeFalsy();
      expect(reply.result.structuredContent).toEqual({ greeting: expected });
      expect(reply.result.content[0].text).toBe(expected);
    });
  });

  it("returns a recoverable error for an unknown timezone", async () => {
    const reply = await mcp({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "get_time", arguments: { timezone: "Mars/Olympus" } },
    });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("Unknown timezone");
  });
});
