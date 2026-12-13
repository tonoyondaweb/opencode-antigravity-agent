import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider";
import { PendingTools } from "../src/mcp/pending.js";
import { OpenCodeMcpServer } from "../src/mcp/server.js";

const readTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "read",
  description: "Read a file",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

const editTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "edit",
  description: "Edit a file",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

async function rpc(url: string, method: string, params?: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await res.json()) as { result?: Record<string, unknown>; error?: unknown };
}

describe("OpenCodeMcpServer & PendingTools", () => {
  test("advertises tools, pauses tools/call on PendingTools, and resolves with OpenCode result", async () => {
    const pending = new PendingTools();
    const server = await OpenCodeMcpServer.start([readTool, editTool], pending);

    try {
      const listRes = await rpc(server.endpointUrl, "tools/list");
      const tools = (listRes.result?.tools ?? []) as { name: string }[];
      expect(tools.map((t) => t.name)).toEqual(["opencode_read", "opencode_edit"]);

      // Intercept dispatched tool call and resolve it asynchronously (simulating OpenCode execution)
      pending.onToolCall((call) => {
        expect(call.toolName).toBe("read");
        expect(JSON.parse(call.input)).toEqual({ path: "README.md" });
        setTimeout(() => {
          pending.resolve(call.callId, {
            content: [{ type: "text", text: "file contents here" }],
          });
        }, 10);
      });

      const callRes = await rpc(server.endpointUrl, "tools/call", {
        name: "opencode_read",
        arguments: { path: "README.md" },
      });
      expect(callRes.result).toEqual({
        content: [{ type: "text", text: "file contents here" }],
      });

      // Switch to plan mode (only `read` active): `tools/list` stays stable (cache-preserving),
      // while calling `opencode_edit` is cleanly gated with an error.
      const added = server.updateTools([readTool]);
      expect(added).toBe(false);

      const listAfter = await rpc(server.endpointUrl, "tools/list");
      expect(((listAfter.result?.tools ?? []) as { name: string }[]).map((t) => t.name)).toEqual([
        "opencode_read",
        "opencode_edit",
      ]);

      const blockedRes = await rpc(server.endpointUrl, "tools/call", {
        name: "opencode_edit",
        arguments: { path: "README.md" },
      });
      expect(blockedRes.result?.isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  test("pushes notifications/tools/list_changed over SSE and truncates oversized text outputs", async () => {
    const pending = new PendingTools();
    const server = await OpenCodeMcpServer.start([readTool], pending, { maxOutputChars: 1000 });
    const ac = new AbortController();

    try {
      // Open Streamable HTTP SSE stream
      const sseRes = await fetch(server.endpointUrl, {
        method: "GET",
        headers: { Accept: "text/event-stream" },
        signal: ac.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const dec = new TextDecoder();

      // Consume initial ": connected" comment
      const first = await reader.read();
      expect(dec.decode(first.value)).toContain("connected");
      expect(server.hasSseClients).toBe(true);

      // Adding a brand-new tool should push notifications/tools/list_changed
      const added = server.updateTools([readTool, editTool]);
      expect(added).toBe(true);

      const notif = await reader.read();
      expect(dec.decode(notif.value)).toContain("notifications/tools/list_changed");

      // Test oversized tool output truncation guard & multimodal preservation
      const bigPayload = "A".repeat(2500);
      pending.onToolCall((call) => {
        pending.resolve(call.callId, {
          content: [
            { type: "text", text: bigPayload },
            { type: "image", data: "AQID", mimeType: "image/png" },
          ],
        });
      });

      const callRes = await rpc(server.endpointUrl, "tools/call", {
        name: "opencode_read",
        arguments: { path: "big.txt" },
      });
      const content = (callRes.result?.content ?? []) as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
      expect(content.length).toBe(2);
      expect(content[0]?.type).toBe("text");
      expect(content[0]?.text).toContain("[Output truncated at 1000 B cap (raw 2500 B).");
      expect(content[1]).toEqual({ type: "image", data: "AQID", mimeType: "image/png" });

      // Verify full output was written to the saved temp file
      const match = content[0]?.text?.match(/Full output saved to: (\S+)\]/);
      expect(match?.[1]).toBeTruthy();
      const savedText = await fs.readFile(match![1]!, "utf8");
      expect(savedText).toBe(bigPayload);
      await fs.unlink(match![1]!).catch(() => undefined);
    } finally {
      ac.abort();
      await server.close();
    }
  });

  test("marks tools with antigravity/alwaysLoad up to eager count and byte budgets, and honors eagerTools: false", async () => {
    const pending = new PendingTools();
    const bigTool: LanguageModelV3FunctionTool = {
      type: "function",
      name: "huge",
      description: "X".repeat(500),
      inputSchema: { type: "object", properties: { payload: { type: "string" } } },
    };

    const budgeted = await OpenCodeMcpServer.start([readTool, editTool, bigTool], pending, {
      maxEagerTools: 5,
      maxEagerSchemaBytes: 400,
    });
    try {
      const listRes = await rpc(budgeted.endpointUrl, "tools/list");
      const tools = (listRes.result?.tools ?? []) as Array<{
        name: string;
        _meta?: Record<string, unknown>;
      }>;
      const byName = new Map(tools.map((t) => [t.name, t]));
      expect(byName.get("opencode_read")?._meta).toEqual({ "antigravity/alwaysLoad": true });
      expect(byName.get("opencode_edit")?._meta).toEqual({ "antigravity/alwaysLoad": true });
      // Overflow tool stays lazy without _meta so Antigravity's customization budget isn't tripped
      expect(byName.get("opencode_huge")?._meta).toBeUndefined();
    } finally {
      await budgeted.close();
    }

    const lazyServer = await OpenCodeMcpServer.start([readTool, editTool], pending, {
      eagerTools: false,
    });
    try {
      const listRes = await rpc(lazyServer.endpointUrl, "tools/list");
      const tools = (listRes.result?.tools ?? []) as Array<{
        name: string;
        _meta?: Record<string, unknown>;
      }>;
      expect(tools.every((t) => t._meta === undefined)).toBe(true);
    } finally {
      await lazyServer.close();
    }
  });
});
