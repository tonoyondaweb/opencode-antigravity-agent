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
      expect(content).toContain("mcp_opencode_*");
      expect(content).toContain("manage_task");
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

  test("SessionManager.tryRewindLiveSession forks with messageId, locks mode to default, and truncates history", async () => {
    const config = resolvePluginConfig({});
    const profile = config.profiles[0]!;
    const manager = new SessionManager(config, profile, process.cwd());

    const forkCalls: unknown[] = [];
    const setModeCalls: Array<{ sid: string; mode: string }> = [];
    const closedSessions: string[] = [];
    const listeners = new Map<string, unknown>();

    const fakeSession = {
      opencodeSessionId: "ses_rewind_1",
      profileKey: "test",
      handle: {
        client: {
          isClosed: false,
          supportsFork: true,
          forkSession: async (params: unknown) => {
            forkCalls.push(params);
            return {
              sessionId: "agy_forked_2",
              modes: { currentModeId: "plan", availableModes: [{ id: "default", name: "Default" }] },
            };
          },
          setMode: async (sid: string, mode: string) => {
            setModeCalls.push({ sid, mode });
          },
          closeSession: async (sid: string) => {
            closedSessions.push(sid);
          },
        },
        listeners,
        refCount: 1,
      },
      mcpServer: { endpointUrl: "http://127.0.0.1:41234/mcp" },
      pendingTools: new PendingTools(),
      agySessionId: "agy_orig_1",
      currentModelId: "gemini-4-neon",
      currentEffort: "high",
      lastTurnMessageId: "step-3",
      history: {
        groups: [
          { role: "user" as const, start: 0, end: 1, hash: "h1" },
          { role: "assistant" as const, start: 1, end: 2, hash: "h2" },
          { role: "user" as const, start: 2, end: 3, hash: "h3" },
        ],
        systemHash: "sys1",
        expectingAssistantReply: true,
        checkpoints: [{ groupCount: 2, messageId: "step-1" }],
        pendingCheckpoint: { groupCount: 4, messageId: "step-3" },
      },
      bufferedUpdates: [],
      bufferedToolCalls: [],
    };
    listeners.set("agy_orig_1", () => undefined);

    const tryRewind = (manager as unknown as {
      tryRewindLiveSession: (
        session: typeof fakeSession,
        forkMessageId: string,
        checkpointGroupCount: number,
      ) => Promise<boolean>;
    }).tryRewindLiveSession.bind(manager);

    const ok = await tryRewind(fakeSession, "step-1", 2);
    expect(ok).toBe(true);
    expect(forkCalls).toEqual([
      {
        sessionId: "agy_orig_1",
        cwd: process.cwd(),
        mcpServers: [{ type: "http", name: "opencode", url: "http://127.0.0.1:41234/mcp", headers: [] }],
        forkMessageId: "step-1",
      },
    ]);
    expect(setModeCalls).toEqual([{ sid: "agy_forked_2", mode: "default" }]);
    expect(closedSessions).toEqual(["agy_orig_1"]);
    expect(fakeSession.agySessionId).toBe("agy_forked_2");
    expect(fakeSession.currentModelId).toBeUndefined();
    expect(fakeSession.currentEffort).toBeUndefined();
    expect(listeners.has("agy_orig_1")).toBe(false);
    expect(listeners.has("agy_forked_2")).toBe(true);
    expect(fakeSession.history.groups.length).toBe(2);
    expect(fakeSession.history.checkpoints).toEqual([{ groupCount: 2, messageId: "step-1" }]);
    expect(fakeSession.history.pendingCheckpoint).toBeUndefined();
  });

  test("SessionManager.applyModelOptions resets effort on model switch and never caches rejected efforts", async () => {
    const config = resolvePluginConfig({});
    const profile = config.profiles[0]!;
    const manager = new SessionManager(config, profile, process.cwd());

    const calls: Array<{ configId: string; value: string }> = [];
    const fakeSession = {
      agySessionId: "agy_1",
      currentModelId: "gemini-4-neon",
      currentEffort: "xhigh" as string | undefined,
      handle: {
        client: {
          setConfigOption: async (_sid: string, configId: string, value: string) => {
            calls.push({ configId, value });
            if (configId === "thought_level" && value === "xhigh") {
              throw new Error("Unsupported thinking level");
            }
          },
        },
      },
    };

    const apply = (manager as unknown as {
      applyModelOptions: (session: typeof fakeSession, modelId: string, effort?: string) => Promise<void>;
    }).applyModelOptions.bind(manager);

    await apply(fakeSession, "gemini-4-carbon", "xhigh");
    expect(fakeSession.currentModelId).toBe("gemini-4-carbon");
    expect(fakeSession.currentEffort).toBeUndefined();

    await apply(fakeSession, "gemini-4-carbon", "high");
    expect(fakeSession.currentEffort).toBe("high");
    expect(calls).toEqual([
      { configId: "model", value: "gemini-4-carbon" },
      { configId: "thought_level", value: "xhigh" },
      { configId: "thought_level", value: "high" },
    ]);
  });
});
