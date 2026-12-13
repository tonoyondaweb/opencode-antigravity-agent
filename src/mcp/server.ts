import http from "node:http";
import type { AddressInfo } from "node:net";
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider";
import { findOriginalTool, toMcpToolName } from "./names.js";
import { DEFAULT_MAX_OUTPUT_CHARS, guardToolResultSize } from "./output-guard.js";
import type { PendingTools } from "./pending.js";

/**
 * Safe default ceiling for eagerly loaded MCP tools (`_meta["antigravity/alwaysLoad"]: true`).
 * Covers all OpenCode Code Mode tools (~7.4 KB across 5 tools) and standard built-in toolsets
 * while preventing oversized third-party MCP catalogs from tripping Antigravity's customization budget.
 */
export const DEFAULT_MAX_EAGER_TOOLS = 20;
export const DEFAULT_MAX_EAGER_SCHEMA_BYTES = 24_000;

interface McpToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly _meta?: Readonly<Record<string, unknown>>;
}

export interface OpenCodeMcpServerOptions {
  /**
   * Maximum total UTF-8 bytes across MCP text content blocks before applying lossless
   * compaction / per-field head+tail budgeting and saving overflow to a local temp file.
   * Set to 0 to disable.
   */
  readonly maxOutputChars?: number;
  /**
   * Optional preferred loopback port to bind on `127.0.0.1` (used on `session/resume`
   * so `agy acp` receives the exact same MCP endpoint URL and preserves server-side KV cache).
   * Falls back cleanly to an ephemeral port (`0`) if the preferred port is unavailable.
   */
  readonly preferredPort?: number;
  /**
   * Whether to attach `_meta: { "antigravity/alwaysLoad": true }` on tools within the eager budget
   * so `agy acp` exposes them directly with full schemas instead of behind lazy `call_mcp_tool`.
   * Defaults to `true`.
   */
  readonly eagerTools?: boolean;
  /** Maximum number of tools marked `antigravity/alwaysLoad`. Defaults to `20`. */
  readonly maxEagerTools?: number;
  /** Maximum cumulative JSON schema UTF-8 bytes marked `antigravity/alwaysLoad`. Defaults to `24_000`. */
  readonly maxEagerSchemaBytes?: number;
}

/**
 * Local loopback Streamable HTTP MCP server bound to `127.0.0.1:0` and registered with `agy acp`
 * via `session/new` (`mcpServers`).
 *
 * Cache-preservation design:
 * - Advertised schemas accumulate as a stable superset across mode switches (e.g. `build` <-> `plan`)
 *   so the top-of-prompt tool prefix does not churn and invalidate LLM KV cache on routine mode toggles.
 * - Calls to tools not in the current turn's `activeTools` are rejected immediately with a clear error.
 * - Supports Streamable HTTP SSE (`GET /mcp` with `Accept: text/event-stream`) to push
 *   `notifications/tools/list_changed` when brand-new tools are added mid-session.
 */
export class OpenCodeMcpServer {
  private readonly server: http.Server;
  private readonly advertisedTools = new Map<string, McpToolDef>();
  private readonly eagerToolNames = new Set<string>();
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly maxOutputChars: number;
  private readonly eagerTools: boolean;
  private readonly maxEagerTools: number;
  private readonly maxEagerSchemaBytes: number;
  private eagerSchemaBytes = 0;
  private activeTools: readonly LanguageModelV3FunctionTool[] = [];
  private boundPort = 0;
  private url = "";

  private constructor(
    private readonly pending: PendingTools,
    options?: OpenCodeMcpServerOptions,
  ) {
    this.maxOutputChars = options?.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
    this.eagerTools = options?.eagerTools !== false;
    this.maxEagerTools =
      typeof options?.maxEagerTools === "number" && options.maxEagerTools >= 0
        ? Math.floor(options.maxEagerTools)
        : DEFAULT_MAX_EAGER_TOOLS;
    this.maxEagerSchemaBytes =
      typeof options?.maxEagerSchemaBytes === "number" && options.maxEagerSchemaBytes >= 0
        ? Math.floor(options.maxEagerSchemaBytes)
        : DEFAULT_MAX_EAGER_SCHEMA_BYTES;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  static async start(
    initialTools: readonly LanguageModelV3FunctionTool[],
    pending: PendingTools,
    options?: OpenCodeMcpServerOptions,
  ): Promise<OpenCodeMcpServer> {
    const instance = new OpenCodeMcpServer(pending, options);
    instance.updateTools(initialTools);
    const listenOn = (port: number) =>
      new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          instance.server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          instance.server.off("error", onError);
          const addr = instance.server.address() as AddressInfo;
          instance.boundPort = addr.port;
          instance.url = `http://127.0.0.1:${addr.port}/mcp`;
          resolve();
        };
        instance.server.once("error", onError);
        instance.server.once("listening", onListening);
        instance.server.listen(port, "127.0.0.1");
      });

    const preferred =
      typeof options?.preferredPort === "number" &&
      Number.isInteger(options.preferredPort) &&
      options.preferredPort > 0 &&
      options.preferredPort <= 65_535
        ? options.preferredPort
        : 0;

    if (preferred > 0) {
      try {
        await listenOn(preferred);
      } catch {
        await listenOn(0);
      }
    } else {
      await listenOn(0);
    }

    return instance;
  }

  get port(): number {
    return this.boundPort;
  }

  get endpointUrl(): string {
    return this.url;
  }

  get hasSseClients(): boolean {
    return this.sseClients.size > 0;
  }

  /**
   * Updates the active toolset for the current turn.
   * Returns `true` if a brand-new unseen tool was added to the advertised superset,
   * and pushes `notifications/tools/list_changed` to any connected SSE listeners.
   */
  updateTools(tools: readonly LanguageModelV3FunctionTool[]): boolean {
    this.activeTools = tools;
    let addedNew = false;
    for (const tool of tools) {
      const mcpName = toMcpToolName(tool.name);
      const isNew = !this.advertisedTools.has(mcpName);
      if (isNew) {
        addedNew = true;
      }
      const description = tool.description ?? `OpenCode tool: ${tool.name}`;
      const inputSchema = tool.inputSchema ?? { type: "object", properties: {} };

      let isEager = this.eagerToolNames.has(mcpName);
      if (!isEager && this.eagerTools && isNew) {
        const schemaBytes = Buffer.byteLength(
          JSON.stringify({ name: mcpName, description, inputSchema }),
          "utf8",
        );
        if (
          this.eagerToolNames.size < this.maxEagerTools &&
          this.eagerSchemaBytes + schemaBytes <= this.maxEagerSchemaBytes
        ) {
          this.eagerToolNames.add(mcpName);
          this.eagerSchemaBytes += schemaBytes;
          isEager = true;
        }
      }

      this.advertisedTools.set(mcpName, {
        name: mcpName,
        description,
        inputSchema,
        ...(isEager ? { _meta: { "antigravity/alwaysLoad": true } } : {}),
      });
    }
    if (addedNew) {
      this.broadcastNotification("notifications/tools/list_changed");
    }
    return addedNew;
  }

  private broadcastNotification(method: string, params?: unknown): void {
    if (this.sseClients.size === 0) return;
    const payload = JSON.stringify({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
    const frame = `event: message\ndata: ${payload}\n\n`;
    for (const client of this.sseClients) {
      if (client.writableEnded || client.destroyed) {
        this.sseClients.delete(client);
        continue;
      }
      try {
        client.write(frame);
      } catch {
        this.sseClients.delete(client);
      }
    }
  }

  async close(): Promise<void> {
    this.pending.cancelAll("MCP server closed.");
    for (const client of this.sseClients) {
      if (!client.writableEnded) {
        try {
          client.end();
        } catch {
          // Ignore broken pipe on teardown.
        }
      }
    }
    this.sseClients.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === "GET") {
      const accept = String(req.headers.accept ?? "");
      if (accept.includes("text/event-stream")) {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(": connected\n\n");
        this.sseClients.add(res);
        req.on("close", () => {
          this.sseClients.delete(res);
        });
        return;
      }
      res.writeHead(405);
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(202);
      res.end();
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }

    let body: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      };
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
      return;
    }

    // Any JSON-RPC notification (no id) receives 202 Accepted per MCP Streamable HTTP.
    if (body.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    let result: unknown;
    try {
      if (body.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "opencode", version: "0.1.0" },
        };
      } else if (body.method === "server/discover") {
        result = {};
      } else if (body.method === "tools/list") {
        result = { tools: [...this.advertisedTools.values()] };
      } else if (body.method === "tools/call") {
        const mcpName = typeof body.params?.name === "string" ? body.params.name : "";
        const active = findOriginalTool(mcpName, this.activeTools);
        if (!active) {
          result = {
            isError: true,
            content: [
              {
                type: "text",
                text: `Tool '${mcpName}' is not available in the current OpenCode mode/agent.`,
              },
            ],
          };
        } else {
          const rawResult = await this.pending.enqueue(active.name, body.params?.arguments);
          result = await guardToolResultSize(rawResult, this.maxOutputChars);
        }
      } else {
        result = {};
      }

      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id ?? null, result }));
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id ?? null,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }),
      );
    }
  }
}
