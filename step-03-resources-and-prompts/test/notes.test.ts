import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { mcpHandler } from "../src/index";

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

describe("learn-mcp-step-03 (tools, resources, notifications, and prompt)", () => {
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
    expect(byName.get_note?.annotations?.readOnlyHint).toBe(true);
    expect(byName.create_note?.annotations?.readOnlyHint).toBe(false);
    expect(byName.delete_note?.annotations?.destructiveHint).toBe(true);
  });

  it("exposes note://{id} resource template, lists notes as resources, and reads them", async () => {
    // 1. Check resource template registration
    const templatesReply = await mcp({
      jsonrpc: "2.0",
      id: 10,
      method: "resources/templates/list",
      params: {},
    });
    expect(templatesReply.result.resourceTemplates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uriTemplate: "note://{id}",
          name: "account-note",
          mimeType: "text/plain",
        }),
      ]),
    );

    // 2. Create a note via tool
    const created = await callTool(11, "create_note", {
      account: "Karachi Foods",
      title: "Price list requested for Friday",
      body: "Called Ali at Karachi Foods. Wants updated bulk flour price list before Friday noon.",
      category: "call",
      priority: "high",
      contactName: "Ali",
    });
    expect(created.result.isError).toBeFalsy();
    const note = created.result.structuredContent.note;
    const expectedUri = `note://${note.id}`;

    // 3. resources/list includes the created note
    const listed = await mcp({
      jsonrpc: "2.0",
      id: 12,
      method: "resources/list",
      params: {},
    });
    expect(listed.result.resources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          uri: expectedUri,
          title: "Karachi Foods: Price list requested for Friday",
          mimeType: "text/plain",
        }),
      ]),
    );

    // 4. resources/read returns the full note text
    const read = await mcp({
      jsonrpc: "2.0",
      id: 13,
      method: "resources/read",
      params: { uri: expectedUri },
    });
    expect(read.result.contents).toHaveLength(1);
    expect(read.result.contents[0].uri).toBe(expectedUri);
    expect(read.result.contents[0].mimeType).toBe("text/plain");
    expect(read.result.contents[0].text).toContain("bulk flour price list");
    expect(read.result.contents[0].text).toContain("Contact: Ali");

    // 5. Missing and malformed note URIs return MCP ResourceNotFoundError (-32602 with data.uri)
    const missingRead = await mcp({
      jsonrpc: "2.0",
      id: 14,
      method: "resources/read",
      params: { uri: "note://note_deadbeef" },
    });
    expect(missingRead.error?.code).toBe(-32602);
    expect(missingRead.error?.data?.uri).toBe("note://note_deadbeef");

    const invalidRead = await mcp({
      jsonrpc: "2.0",
      id: 15,
      method: "resources/read",
      params: { uri: "note://not-a-valid-id" },
    });
    expect(invalidRead.error?.code).toBe(-32602);
    expect(invalidRead.error?.data?.uri).toBe("note://not-a-valid-id");

    // 6. Deleting the note removes it from resources/list
    const deleted = await callTool(16, "delete_note", { id: note.id });
    expect(deleted.result.isError).toBeFalsy();

    const listedAfterDelete = await mcp({
      jsonrpc: "2.0",
      id: 17,
      method: "resources/list",
      params: {},
    });
    expect(
      listedAfterDelete.result.resources.some(
        (r: { uri: string }) => r.uri === expectedUri,
      ),
    ).toBe(false);
  });

  it("exposes the summarize_notes prompt with an optional tag argument", async () => {
    const promptsReply = await mcp({
      jsonrpc: "2.0",
      id: 20,
      method: "prompts/list",
      params: {},
    });
    const prompt = promptsReply.result.prompts.find(
      (p: { name: string }) => p.name === "summarize_notes",
    );
    expect(prompt).toBeDefined();
    expect(prompt.arguments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "tag",
          required: false,
        }),
      ]),
    );

    // Without tag
    const allNotesPrompt = await mcp({
      jsonrpc: "2.0",
      id: 21,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: {} },
    });
    expect(allNotesPrompt.result.messages).toHaveLength(1);
    expect(allNotesPrompt.result.messages[0].role).toBe("user");
    expect(allNotesPrompt.result.messages[0].content.text).toContain("list_notes");
    expect(allNotesPrompt.result.messages[0].content.text).toContain("note://{id}");

    // With tag
    const taggedPrompt = await mcp({
      jsonrpc: "2.0",
      id: 22,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: { tag: "high" } },
    });
    expect(taggedPrompt.result.messages[0].content.text).toContain('"high"');
    expect(taggedPrompt.result.messages[0].content.text).toContain("get_note");
  });

  it("emits notifications/resources/list_changed to an open subscriptions/listen stream on create and delete", async () => {
    const abortController = new AbortController();
    // Call the exported module-level mcpHandler directly so both requests run in
    // the same Vitest I/O context (avoiding workerd's RPC stream proxy boundary).
    const listenResponse = await mcpHandler.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "text/event-stream, application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "subscriptions/listen",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "sub-1",
          method: "subscriptions/listen",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
            notifications: {
              resourcesListChanged: true,
            },
          },
        }),
        signal: abortController.signal,
      }),
    );

    expect(listenResponse.status).toBe(200);
    expect(listenResponse.headers.get("content-type")).toContain("text/event-stream");
    expect(listenResponse.body).not.toBeNull();

    const reader = listenResponse.body!.getReader();
    const decoder = new TextDecoder();

    async function readNextDataEvent(): Promise<any> {
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          throw new Error(`Stream closed before expected event. Buffer: ${buffer}`);
        }
        buffer += decoder.decode(value, { stream: true });
        const dataLine = buffer
          .split("\n")
          .find((line) => line.startsWith("data: "));
        if (dataLine) {
          return JSON.parse(dataLine.slice("data: ".length));
        }
      }
    }

    async function callViaHandler(id: number, name: string, args: Record<string, unknown>) {
      const response = await mcpHandler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            host: "localhost",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      const json = response.headers.get("content-type")?.includes("text/event-stream")
        ? text
            .split("\n")
            .filter((line) => line.startsWith("data: "))
            .map((line) => line.slice("data: ".length))
            .join("")
        : text;
      return JSON.parse(json);
    }

    // First SSE message acknowledges the honored subscription filter.
    const ack = await readNextDataEvent();
    expect(ack.method).toBe("notifications/subscriptions/acknowledged");
    expect(ack.params.notifications.resourcesListChanged).toBe(true);

    // Creating a note triggers notifications/resources/list_changed on the open stream.
    const created = await callViaHandler(30, "create_note", {
      account: "Lahore Fresh Mart",
      title: "Monthly restock confirmed",
      body: "Confirmed 20 cartons of cooking oil for next Tuesday delivery.",
      category: "order",
      priority: "normal",
    });
    const noteId = created.result.structuredContent.note.id;

    const afterCreateEvent = await readNextDataEvent();
    expect(afterCreateEvent.method).toBe("notifications/resources/list_changed");

    // Deleting the note also triggers notifications/resources/list_changed.
    await callViaHandler(31, "delete_note", { id: noteId });
    const afterDeleteEvent = await readNextDataEvent();
    expect(afterDeleteEvent.method).toBe("notifications/resources/list_changed");

    abortController.abort();
    await reader.cancel();
  });
});
