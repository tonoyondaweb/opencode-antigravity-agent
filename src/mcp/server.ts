import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider";
import { findOriginalTool, toMcpToolName } from "./names.js";
import type { McpToolCallResult, McpToolContent, PendingTools } from "./pending.js";

interface McpToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
}

export interface OpenCodeMcpServerOptions {
  /**
   * Maximum characters for a single MCP text content block before saving overflow
   * to a local temp file with a head preview. Set to 0 to disable.
   */
  readonly maxOutputChars?: number;
}

const DEFAULT_MAX_OUTPUT_CHARS = 8_000;
const OUTPUT_DIR = path.join(os.tmpdir(), "opencode", "antigravity-output");

async function guardToolResultSize(result: McpToolCallResult, maxOutputChars: number): Promise<McpToolCallResult> {
  if (maxOutputChars <= 0) return result;

  let changed = false;
  const content: McpToolContent[] = [];

  for (const item of result.content) {
    if (item.type !== "text" || item.text.length <= maxOutputChars) {
      content.push(item);
      continue;
    }

    changed = true;
    const headLen = Math.max(512, maxOutputChars - 300);
    let savedNote = "";
    try {
      await fs.mkdir(OUTPUT_DIR, { recursive: true });
      const filePath = path.join(OUTPUT_DIR, `tool-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.txt`);
      await fs.writeFile(filePath, item.text, "utf8");
      savedNote = ` Full output saved to: ${filePath}`;
    } catch {
      // If writing temp file fails, still return the bounded preview.
    }

    content.push({
      type: "text",
      text: `${item.text.slice(0, headLen)}\n\n[Output truncated at ${maxOutputChars} chars (total ${item.text.length} chars).${savedNote}]`,
    });
  }

  return changed ? { ...result, content } : result;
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
  private readonly sseClients = new Set<http.ServerResponse>();
  private readonly maxOutputChars: number;
  private activeTools: readonly LanguageModelV3FunctionTool[] = [];
  private url = "";

  private constructor(
    private readonly pending: PendingTools,
    options?: OpenCodeMcpServerOptions,
  ) {
    this.maxOutputChars = options?.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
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
    await new Promise<void>((resolve, reject) => {
      instance.server.once("error", reject);
      instance.server.listen(0, "127.0.0.1", () => {
        const addr = instance.server.address() as AddressInfo;
        instance.url = `http://127.0.0.1:${addr.port}/mcp`;
        resolve();
      });
    });
    return instance;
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
      if (!this.advertisedTools.has(mcpName)) {
        addedNew = true;
      }
      this.advertisedTools.set(mcpName, {
        name: mcpName,
        description: tool.description ?? `OpenCode tool: ${tool.name}`,
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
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
