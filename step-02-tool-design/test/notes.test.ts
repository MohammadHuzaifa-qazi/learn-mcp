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
  // any: each test asserts the exact response shape.
  return JSON.parse(json);
}

function callTool(id: number, name: string, args: Record<string, unknown> = {}) {
  return mcp({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

describe("learn-mcp-step-02 (notes toolset)", () => {
  it("lists all four notes tools with required safety annotations", async () => {
    const reply = await mcp({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const tools: Array<{
      name: string;
      title?: string;
      description?: string;
      annotations?: Record<string, boolean>;
    }> = reply.result.tools;

    expect(tools.map((t) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(byName.list_notes?.annotations?.readOnlyHint).toBe(true);
    expect(byName.list_notes?.annotations?.destructiveHint).toBe(false);

    expect(byName.get_note?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get_note?.annotations?.destructiveHint).toBe(false);

    expect(byName.create_note?.annotations?.readOnlyHint).toBe(false);
    expect(byName.create_note?.annotations?.destructiveHint).toBe(false);

    expect(byName.delete_note?.annotations?.readOnlyHint).toBe(false);
    expect(byName.delete_note?.annotations?.destructiveHint).toBe(true);

    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.description && tool.description.length > 30).toBe(true);
    }
  });

  it("creates, lists, filters, gets, and deletes notes across stateless KV requests", async () => {
    // 1. Create two notes in separate requests
    const created1 = await callTool(10, "create_note", {
      account: "Karachi Foods",
      title: "Price list requested for Friday",
      body: "Called Ali at Karachi Foods. Wants updated bulk flour price list before Friday noon.",
      category: "call",
      priority: "high",
      contactName: "Ali",
    });
    expect(created1.result.isError).toBeFalsy();
    const note1 = created1.result.structuredContent.note;
    expect(note1.id).toMatch(/^note_[a-f0-9]{8}$/);
    expect(created1.result.content[0].text).toContain(note1.id);

    const created2 = await callTool(11, "create_note", {
      account: "Lahore Fresh Mart",
      title: "Monthly restock confirmed",
      body: "Confirmed 20 cartons of cooking oil for next Tuesday delivery.",
      category: "order",
      priority: "normal",
    });
    expect(created2.result.isError).toBeFalsy();
    const note2 = created2.result.structuredContent.note;

    // 2. List all notes
    const listedAll = await callTool(12, "list_notes", {});
    expect(listedAll.result.isError).toBeFalsy();
    expect(listedAll.result.structuredContent.totalMatching).toBe(2);
    expect(listedAll.result.structuredContent.returned).toBe(2);
    expect(listedAll.result.structuredContent.truncated).toBe(false);

    // 3. Filter by account + priority
    const listedFiltered = await callTool(13, "list_notes", {
      account: "karachi",
      priority: "high",
    });
    expect(listedFiltered.result.structuredContent.totalMatching).toBe(1);
    expect(listedFiltered.result.structuredContent.notes[0].id).toBe(note1.id);

    // 4. Get full note body by ID
    const fetched = await callTool(14, "get_note", { id: note1.id });
    expect(fetched.result.isError).toBeFalsy();
    expect(fetched.result.structuredContent.note.body).toContain("bulk flour price list");
    expect(fetched.result.structuredContent.note.contactName).toBe("Ali");

    // 5. Delete note 1 and verify it is gone
    const deleted = await callTool(15, "delete_note", { id: note1.id });
    expect(deleted.result.isError).toBeFalsy();
    expect(deleted.result.structuredContent).toEqual({
      deleted: true,
      id: note1.id,
      account: "Karachi Foods",
      title: "Price list requested for Friday",
    });

    const afterDelete = await callTool(16, "get_note", { id: note1.id });
    expect(afterDelete.result.isError).toBe(true);
    expect(afterDelete.result.content[0].text).toContain("not found");
    expect(afterDelete.result.content[0].text).toContain("list_notes");

    // Note 2 still exists
    const remaining = await callTool(17, "list_notes", {});
    expect(remaining.result.structuredContent.totalMatching).toBe(1);
    expect(remaining.result.structuredContent.notes[0].id).toBe(note2.id);
  });

  it("returns clear recoverable errors for malformed IDs and missing notes", async () => {
    const badFormat = await callTool(20, "get_note", { id: "not-a-valid-id" });
    expect(badFormat.result.isError).toBe(true);
    expect(badFormat.result.content[0].text).toContain("Invalid note ID");
    expect(badFormat.result.content[0].text).toContain("list_notes");

    const missing = await callTool(21, "delete_note", { id: "note_deadbeef" });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content[0].text).toContain("not found");
    expect(missing.result.content[0].text).toContain("list_notes");
  });
});
