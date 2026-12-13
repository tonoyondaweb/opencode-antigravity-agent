import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Plugin } from "@opencode/plugin";
import { ensureBridgeAgentFile } from "../src/acp/agent-file.js";
import { resolvePluginConfig, type ProfileConfig } from "../src/config.js";
import { resolveActiveProfileWithConnection } from "../src/integration.js";
import { PendingTools } from "../src/mcp/pending.js";
import { SessionManager } from "../src/sessions.js";

describe("Integration & Bridge Agent & Parallel Tool Calls", () => {
  test("resolveActiveProfileWithConnection wires external Vertex AI form values", async () => {
    const baseProfile: ProfileConfig = {
      id: "vertex",
      name: "Antigravity (Vertex)",
      authMode: "oauth-personal",
    };

    const mockCtx = {
      integration: {
        connection: {
          active: async () => ({ id: "conn_1" }),
          resolve: async () => ({
            type: "external",
            values: { gcpProject: "my-gcp-project", gcpLocation: "us-central1" },
          }),
        },
      },
    } as unknown as Plugin.Context;

    const resolved = await resolveActiveProfileWithConnection(mockCtx, baseProfile);
    expect(resolved.profile.authMode).toBe("agent-platform");
    expect(resolved.profile.gcpProject).toBe("my-gcp-project");
    expect(resolved.profile.gcpLocation).toBe("us-central1");
  });

  test("ensureBridgeAgentFile writes neutral opencode MCP guidance and defaults excludeDefaultComponents to false", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-agent-test-"));
    try {
      const profile: ProfileConfig = {
        id: "test",
        name: "Test",
        authMode: "oauth-personal",
        geminiDir: tmpDir,
      };
      const filePath = await ensureBridgeAgentFile("opencode-bridge", profile);
      const content = await fs.readFile(filePath, "utf8");
      expect(content).toContain("tools: []");
      expect(content).toContain("excludeDefaultComponents: false");
      expect(content).toContain("opencode_");
      expect(content).not.toContain("You are operating inside OpenCode");
      expect(content).not.toContain("NEVER call Antigravity");

      await ensureBridgeAgentFile("opencode-bridge", profile, { excludeDefaultComponents: true });
      const stripped = await fs.readFile(filePath, "utf8");
      expect(stripped).toContain("excludeDefaultComponents: true");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("SessionManager batches parallel MCP tool calls within toolCallBatchMs into a single step", async () => {
    const config = resolvePluginConfig({ toolCallBatchMs: 25 });
    const profile = config.profiles[0]!;
    const manager = new SessionManager(config, profile, process.cwd());

    const pendingTools = new PendingTools();
    const listeners = new Map();
    const fakeSession = {
      opencodeSessionId: "ses_test_1",
      profileKey: "test",
      handle: {
        client: {
          isClosed: false,
          supportsFork: false,
          cancel: () => undefined,
          closeSession: async () => undefined,
          close: () => undefined,
        },
        listeners,
        refCount: 1,
      },
      mcpServer: { updateTools: () => false, close: async () => undefined },
      pendingTools,
      agySessionId: "agy_1",
      activePromptPromise: undefined as Promise<void> | undefined,
      activeStep: undefined,
      bufferedUpdates: [] as never[],
      bufferedToolCalls: [] as never[],
    };

    const emitted: LanguageModelV3StreamPart[] = [];
    const ac = new AbortController();

    // Invoke private executeStep directly to deterministically test parallel tool call batching
    const executeStep = (manager as unknown as {
      executeStep: (
        session: typeof fakeSession,
        req: { emit: (p: LanguageModelV3StreamPart) => void; signal: AbortSignal },
        startOrResume: () => Promise<void>,
      ) => Promise<void>;
    }).executeStep.bind(manager);

    // Wire persistent MCP bridge (normally attached at session creation) before enqueueing any calls
    pendingTools.onToolCall((call) => {
      fakeSession.activeStep?.onToolCall(call);
    });

    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    const stepPromise = executeStep(
      fakeSession,
      { emit: (p) => emitted.push(p), signal: ac.signal },
      async () => {
        p1 = pendingTools.enqueue("read", { path: "a.ts" });
        p2 = pendingTools.enqueue("read", { path: "b.ts" });
        fakeSession.activePromptPromise = new Promise<void>(() => undefined);
      },
    );

    await stepPromise;

    const toolCalls = emitted.filter((p) => p.type === "tool-call");
    expect(toolCalls.length).toBe(2);
    const finish = emitted.find((p) => p.type === "finish");
    expect(finish && finish.type === "finish" ? finish.finishReason.unified : "").toBe("tool-calls");
    expect(pendingTools.pendingCount).toBe(2);

    // Clean up pending promises
    pendingTools.cancelAll("done");
    await Promise.all([p1, p2]);
  });
});
