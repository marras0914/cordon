import { randomUUID } from "node:crypto";
import http from "node:http";
import type { HTTPGatewayConfig } from "@getcordon/policy";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { ServerFactory, TransportLifecycle } from "./index.js";

const DEFAULT_PORT = 7777;
const DEFAULT_HOST = "127.0.0.1";
const MCP_PATH = "/mcp";
/** Most sessions kept open at once. Past this, the oldest is closed (clients that never send DELETE can't pile up). */
export const MAX_SESSIONS = 256;
/** Largest JSON-RPC body accepted on a request that starts a session. */
const MAX_INIT_BODY = 1024 * 1024;

interface Session {
  server: Server;
  transport: StreamableHTTPServerTransport;
}

/**
 * HTTP transport built on the MCP SDK's `StreamableHTTPServerTransport`.
 *
 * In the SDK, a stateful transport (one with a `sessionIdGenerator`) serves exactly one session: a second
 * `initialize` on it is refused. So this lifecycle keeps one transport and one MCP `Server` (from `serverFactory`)
 * per client session:
 *
 *   - A POST `initialize` without an `mcp-session-id` header creates a new session. The SDK assigns its id and
 *     returns it in the response header.
 *   - Every later request carries that header and is routed to its session's transport. An unknown or expired id
 *     gets 404, which tells a Streamable HTTP client to start a new session.
 *   - A DELETE (or the transport closing) removes the session.
 *
 * Policy, audit, rate limits and call-graph state live in the gateway's shared `Interceptor`, so every session is
 * governed by the same rules and the gateway stays single-tenant.
 *
 * The HTTP listener also rejects other paths (404) and checks the Bearer token (401) before anything else.
 */
export class HTTPLifecycle implements TransportLifecycle {
  private serverFactory?: ServerFactory;
  private readonly sessions = new Map<string, Session>();
  private httpServer?: http.Server;

  constructor(private readonly config: HTTPGatewayConfig) {}

  /** Open sessions, for tests and diagnostics. */
  get sessionCount(): number {
    return this.sessions.size;
  }

  async start(serverFactory: ServerFactory): Promise<void> {
    this.serverFactory = serverFactory;

    this.httpServer = http.createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        process.stderr.write(`[cordon] http handler error: ${err}\n`);
        if (!res.headersSent) {
          this.respond(res, 500, "Internal server error");
        }
      });
    });

    const port = this.config.port ?? DEFAULT_PORT;
    const host = this.config.host ?? DEFAULT_HOST;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.httpServer?.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.httpServer?.removeListener("error", onError);
        resolve();
      };
      this.httpServer!.once("error", onError);
      this.httpServer!.once("listening", onListening);
      this.httpServer!.listen(port, host);
    });

    process.stderr.write(
      `[cordon] HTTP gateway listening on http://${host}:${this.port ?? port}${MCP_PATH}\n`,
    );
  }

  /** The bound port (useful when started with port 0). */
  get port(): number | undefined {
    const addr = this.httpServer?.address();
    return addr && typeof addr === "object" ? addr.port : undefined;
  }

  async stop(): Promise<void> {
    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve());
        this.httpServer!.closeAllConnections?.();
      });
    }
    const open = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(open.map((s) => this.closeSession(s)));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "", `http://${req.headers.host ?? "localhost"}`);

    if (url.pathname !== MCP_PATH) {
      return this.respond(res, 404, "Not found");
    }

    if (!this.checkAuth(req)) {
      return this.respond(res, 401, "Unauthorized");
    }

    const header = req.headers["mcp-session-id"];
    const sessionId = Array.isArray(header) ? header[0] : header;

    if (sessionId) {
      const session = this.sessions.get(sessionId);
      if (!session) {
        return this.respond(
          res,
          404,
          "Unknown or expired session; start a new one with initialize",
        );
      }
      // GET (SSE stream), POST (messages) and DELETE (end the session) all go to that session's transport.
      return session.transport.handleRequest(req, res);
    }

    // No session yet: only an initialize request may start one.
    if (req.method !== "POST") {
      return this.respond(res, 400, "Missing mcp-session-id header");
    }
    let body: unknown;
    try {
      body = await readJson(req, MAX_INIT_BODY);
    } catch (err) {
      return this.respond(res, 400, `Invalid request body: ${(err as Error).message}`);
    }
    if (!isInitializeRequest(body)) {
      return this.respond(res, 400, "No session: send an initialize request first");
    }

    await this.openSession(req, res, body);
  }

  private async openSession(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    body: unknown,
  ): Promise<void> {
    if (!this.serverFactory) throw new Error("HTTP transport not started");
    const server = this.serverFactory();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id: string) => {
        this.sessions.set(id, { server, transport });
        this.evictOldest();
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  /** Keep at most MAX_SESSIONS open: close the oldest (Map keeps insertion order). */
  private evictOldest(): void {
    while (this.sessions.size > MAX_SESSIONS) {
      const [oldestId, oldest] = this.sessions.entries().next().value as [string, Session];
      this.sessions.delete(oldestId);
      void this.closeSession(oldest);
    }
  }

  private async closeSession(session: Session): Promise<void> {
    await session.transport.close().catch(() => {});
    await session.server.close().catch(() => {});
  }

  private checkAuth(req: http.IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") return false;
    const idx = header.indexOf(" ");
    if (idx === -1) return false;
    const scheme = header.slice(0, idx);
    const token = header.slice(idx + 1).trim();
    if (scheme !== "Bearer" || !token) return false;
    return constantTimeEquals(token, this.config.authToken);
  }

  private respond(res: http.ServerResponse, status: number, message: string): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: message }));
  }
}

/** Read and parse a JSON request body, refusing anything over `limit` bytes. */
function readJson(req: http.IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("not JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * Constant-time string comparison. Prevents timing attacks on the auth token
 * by ensuring comparison runs in time proportional to the longer string,
 * not to the first byte that differs.
 */
function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
