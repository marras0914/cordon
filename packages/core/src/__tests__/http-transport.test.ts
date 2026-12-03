import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HTTPLifecycle } from "../transport/http.js";

const TOKEN = "test-token-0123456789";

function makeServer(): Server {
  const server = new Server({ name: "test", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "echo", inputSchema: { type: "object" } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: "text", text: JSON.stringify(req.params.arguments ?? {}) }],
  }));
  return server;
}

describe("HTTPLifecycle", () => {
  let gateway: HTTPLifecycle;
  let url: URL;

  beforeEach(async () => {
    gateway = new HTTPLifecycle({
      transport: "http",
      port: 0,
      host: "127.0.0.1",
      authToken: TOKEN,
    } as never);
    await gateway.start(makeServer);
    url = new URL(`http://127.0.0.1:${gateway.port}/mcp`);
  });

  afterEach(async () => {
    await gateway.stop();
  });

  async function connect(
    token = TOKEN,
  ): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "c", version: "0.0.0" });
    await client.connect(transport);
    return { client, transport };
  }

  it("serves sequential sessions, each one ended by its client", async () => {
    for (let i = 0; i < 3; i++) {
      const { client, transport } = await connect();
      const res = await client.callTool({ name: "echo", arguments: { i } });
      expect((res.content as { text: string }[])[0].text).toBe(JSON.stringify({ i }));
      await transport.terminateSession();
      await client.close();
    }
    expect(gateway.sessionCount).toBe(0);
  });

  it("serves concurrent sessions, and ending one leaves the others working", async () => {
    const a = await connect();
    const b = await connect();
    expect(a.transport.sessionId).not.toBe(b.transport.sessionId);
    expect(gateway.sessionCount).toBe(2);

    await a.transport.terminateSession();
    await a.client.close();

    const tools = await b.client.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual(["echo"]);
    expect(gateway.sessionCount).toBe(1);
    await b.client.close();
  });

  it("answers 404 for an unknown session id", async () => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "mcp-session-id": "not-a-session",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(404);
  });

  it("refuses a non-initialize request without a session", async () => {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(400);
    expect(gateway.sessionCount).toBe(0);
  });

  it("checks the token before anything else", async () => {
    await expect(connect("wrong-token-000000000")).rejects.toThrow();
    const res = await fetch(url, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
    expect(gateway.sessionCount).toBe(0);
  });

  it("answers 404 on other paths", async () => {
    const res = await fetch(new URL("/other", url), {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(res.status).toBe(404);
  });
});
