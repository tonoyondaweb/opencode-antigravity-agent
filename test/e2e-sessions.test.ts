import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import type { Plugin } from "@opencode/plugin";
import { ensureBridgeAgentFile } from "../src/acp/agent-file.js";
import { AgyAcpClient } from "../src/acp/client.js";
import { probeProfile } from "../src/acp/probe.js";
import { parseAntigravityTitleModel, resolvePluginConfig, resolveTitleModel, type ProfileConfig } from "../src/config.js";
import { registerProfileHooks } from "../src/hooks.js";
import { AntigravityLanguageModel } from "../src/language-model/model.js";
import { FORK_SESSION_HEADER, REQUEST_KIND_HEADER, SESSION_ID_HEADER } from "../src/language-model/request-kind.js";
import { createMemorySessionBindingStore, createPluginSessionBindingStore } from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import { createFakeAgyHarness } from "./helpers/fake-agy.js";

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

function user(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): LanguageModelV3Prompt[number] {
  return { role: "assistant", content: [{ type: "text", text }] };
}

async function collectStream(
  model: AntigravityLanguageModel,
  opts: Parameters<AntigravityLanguageModel["doStream"]>[0],
) {
  const { stream } = await model.doStream(opts);
  const parts: LanguageModelV3StreamPart[] = [];
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("");
  const toolCalls = parts.filter((p) => p.type === "tool-call");
  const finish = parts.find((p) => p.type === "finish");
  return { parts, text, toolCalls, finish };
}

async function withTempWorkspace<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-e2e-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function makeConfigAndProfile(dir: string, agyPath: string, overrides: Record<string, unknown> = {}) {
  const profile: ProfileConfig = {
    id: "work",
    name: "Antigravity (Work)",
    authMode: "oauth-personal",
    geminiDir: path.join(dir, "gemini"),
    appDataDir: "antigravity-acp",
  };
  const config = resolvePluginConfig({
    agyPath,
    toolCallBatchMs: 25,
    profiles: [profile],
    ...overrides,
  });
  return { config, profile };
}

describe("End-to-End ACP + MCP Session Lifecycle", () => {
  test("probeProfile filters orchestrator models by default, parses per-model efforts, and honors includeOrchestratorModels", async () => {
    await withTempWorkspace(async (dir) => {
      const harness = await createFakeAgyHarness(dir);
      const { config, profile } = makeConfigAndProfile(dir, harness.binPath);

      const probed = await probeProfile(config, profile, dir);
      const byId = new Map(probed.models.map((m) => [m.id, m]));
      expect(probed.supportsFork).toBe(true);
      expect(probed.tier).toEqual({ id: "g1-pro", name: "Pro" });
      expect(byId.has("gemini-pro-orchestrator-neon")).toBe(false);
      expect(byId.get("gemini-4-neon")?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
      expect(byId.get("gemini-4-carbon")?.efforts).toEqual(["low", "medium", "high"]);
      expect(byId.get("claude-opus-5-5")?.efforts).toEqual(["low", "medium", "high"]);

      const withOrch = await probeProfile(
        { ...config, includeOrchestratorModels: true },
        profile,
        dir,
      );
      expect(withOrch.models.find((m) => m.id === "gemini-pro-orchestrator-neon")?.efforts).toEqual([]);
    });
  });

  test("full vertical stack: eager MCP alwaysLoad, parallel tool batching, default mode lock, rejected-effort recovery, and doGenerate", async () => {
    await withTempWorkspace(async (dir) => {
      const harness = await createFakeAgyHarness(dir);
      const { config, profile } = makeConfigAndProfile(dir, harness.binPath);
      const manager = new SessionManager(config, profile, dir);
      const env = {
        FAKE_AGY_LOG: harness.logPath,
        FAKE_AGY_STATE: harness.statePath,
        FAKE_AGY_INIT_MODE: "plan",
      };

      try {
        const model = new AntigravityLanguageModel("antigravity-agent:work", "gemini-4-carbon", manager, {
          env,
        });

        const gen = await model.doGenerate({
          prompt: [{ role: "system", content: "Base" }, user("[LIST_MCP_TOOLS]")],
          tools: [readTool, editTool],
          providerOptions: { google: { thinkingConfig: { thinkingLevel: "xhigh" } } },
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_stack" },
        });
        const textBlock = gen.content.find((c) => c.type === "text");
        const listed = JSON.parse(textBlock && textBlock.type === "text" ? textBlock.text : "[]") as Array<{
          name: string;
          _meta?: Record<string, unknown>;
        }>;
        expect(listed.map((t) => t.name)).toEqual(["opencode_read", "opencode_edit"]);
        expect(listed.every((t) => t._meta?.["antigravity/alwaysLoad"] === true)).toBe(true);
        expect(gen.content.some((c) => c.type === "reasoning" && c.text === "thinking")).toBe(true);

        const events1 = await harness.readEvents();
        expect(events1.some((e) => e.method === "session/set_mode" && e.params?.modeId === "default")).toBe(true);

        const step1Prompt: LanguageModelV3Prompt = [
          { role: "system", content: "Base" },
          user("[CALL_PARALLEL]"),
        ];
        const step1 = await collectStream(model, {
          prompt: step1Prompt,
          tools: [readTool, editTool],
          providerOptions: { google: { thinkingConfig: { thinkingLevel: "high" } } },
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_parallel" },
        });
        expect(step1.toolCalls).toHaveLength(2);
        expect(step1.finish?.type === "finish" ? step1.finish.finishReason.unified : "").toBe("tool-calls");

        const step2Prompt: LanguageModelV3Prompt = [
          ...step1Prompt,
          {
            role: "assistant",
            content: step1.toolCalls.map((tc) => ({
              type: "tool-call" as const,
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              input: JSON.parse(tc.input),
            })),
          },
          {
            role: "tool",
            content: step1.toolCalls.map((tc, i) => ({
              type: "tool-result" as const,
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              output: { type: "text" as const, value: i === 0 ? "FILE_A" : "EDITED_B" },
            })),
          },
        ];
        const step2 = await collectStream(model, {
          prompt: step2Prompt,
          tools: [readTool, editTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_parallel" },
        });
        expect(step2.text).toBe("TOOLS:FILE_A|EDITED_B");
        expect(step2.finish?.type === "finish" ? step2.finish.finishReason.unified : "").toBe("stop");
      } finally {
        await manager.closeAll();
      }
    });
  });

  test("multiplexing, warm build->plan diff without rotation, LRU/idle eviction, and lossless session/resume with mcpPort + initialSystemPrompt", async () => {
    await withTempWorkspace(async (dir) => {
      const harness = await createFakeAgyHarness(dir);
      const storage = new Map<string, unknown>();
      const bindingStore = createPluginSessionBindingStore({
        get: async (k) => storage.get(k),
        set: async (k, v) => {
          storage.set(k, v);
        },
      });
      const { config, profile } = makeConfigAndProfile(dir, harness.binPath, {
        maxResidentSessions: 1,
        idleTimeoutMs: 60_000,
      });
      const manager = new SessionManager(config, profile, dir, async () => profile, bindingStore);
      const env = { FAKE_AGY_LOG: harness.logPath, FAKE_AGY_STATE: harness.statePath };
      const model = new AntigravityLanguageModel("antigravity-agent:work", "gemini-4-neon", manager, { env });

      const sharedPrefix =
        "Shared intro section explaining workspace rules and coding conventions.\n\n" +
        "Shared tool catalog describing read, edit, grep, glob, and shell tools in detail.\n\n" +
        "Shared environment metadata with repository paths and formatting guidance.";
      const buildSys = `${sharedPrefix}\n\nBuild mode: edit freely.`;
      const planSys = `${sharedPrefix}\n\nPlan mode: read-only.`;

      try {
        const t1 = await collectStream(model, {
          prompt: [{ role: "system", content: buildSys }, user("remember KEY-ONE")],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_A" },
        });

        const t2 = await collectStream(model, {
          prompt: [{ role: "system", content: planSys }, user("remember KEY-ONE"), assistant(t1.text), user("now plan")],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_A" },
        });
        expect(t2.text).toContain("ACK:");

        const eventsBeforeEvict = await harness.readEvents();
        expect(eventsBeforeEvict.filter((e) => e.method === "session/new")).toHaveLength(1);
        const prompt2 = eventsBeforeEvict.filter((e) => e.method === "session/prompt")[1];
        const prompt2Text = ((prompt2?.params?.prompt as Array<{ text?: string }>) ?? []).map((b) => b.text).join("\n");
        expect(prompt2Text).toContain("<system-update>");
        expect(prompt2Text).toContain("Plan mode: read-only.");
        expect(prompt2Text).not.toContain("Shared intro.");

        const bindingA = await bindingStore.get(profile.id, "ses_A");
        expect(bindingA?.mcpPort).toBeGreaterThan(0);
        expect(bindingA?.initialSystemPrompt).toBe(buildSys);

        await collectStream(model, {
          prompt: [{ role: "system", content: buildSys }, user("session B")],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_B" },
        });

        const pids = new Set((await harness.readEvents()).map((e) => e.pid));
        expect(pids.size).toBe(1);

        const t3 = await collectStream(model, {
          prompt: [
            { role: "system", content: planSys },
            user("remember KEY-ONE"),
            assistant(t1.text),
            user("now plan"),
            assistant(t2.text),
            user("[RECALL_KEYS]"),
          ],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_A" },
        });
        expect(t3.text).toBe("KEYS:KEY-ONE");

        const resumeEvent = (await harness.readEvents()).find((e) => e.method === "session/resume");
        expect(resumeEvent).toBeTruthy();
        const resumedMcpUrl = (resumeEvent?.params?.mcpServers as Array<{ url: string }> | undefined)?.[0]?.url;
        expect(resumedMcpUrl).toBe(`http://127.0.0.1:${bindingA!.mcpPort}/mcp`);
        expect(
          (resumeEvent?.params?._meta as { antigravity?: { systemPrompt?: { append?: string } } })?.antigravity
            ?.systemPrompt?.append,
        ).toBe(buildSys);
      } finally {
        await manager.closeAll();
      }
    });
  });

  test("native per-turn session/fork rewind works on both live and idle-evicted sessions without flattening", async () => {
    await withTempWorkspace(async (dir) => {
      const harness = await createFakeAgyHarness(dir);
      const bindingStore = createMemorySessionBindingStore();
      const { config, profile } = makeConfigAndProfile(dir, harness.binPath, { idleTimeoutMs: 60_000 });
      const manager = new SessionManager(config, profile, dir, async () => profile, bindingStore);
      const env = {
        FAKE_AGY_LOG: harness.logPath,
        FAKE_AGY_STATE: harness.statePath,
        FAKE_AGY_FORK_MODE: "plan",
      };
      const model = new AntigravityLanguageModel("antigravity-agent:work", "gemini-4-neon", manager, { env });
      const sys = { role: "system" as const, content: "Base" };

      try {
        const r1 = await collectStream(model, {
          prompt: [sys, user("store KEY-ALPHA")],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_rewind" },
        });
        const r2 = await collectStream(model, {
          prompt: [sys, user("store KEY-ALPHA"), assistant(r1.text), user("store KEY-BETA")],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_rewind" },
        });
        expect(r2.text).toContain("ACK:");

        const r3 = await collectStream(model, {
          prompt: [sys, user("store KEY-ALPHA"), assistant(r1.text), user("[RECALL_KEYS] live rewind")],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_rewind" },
        });
        expect(r3.text).toBe("KEYS:KEY-ALPHA");

        const eventsAfterLive = await harness.readEvents();
        const liveFork = eventsAfterLive.find((e) => e.method === "session/fork");
        expect(
          (liveFork?.params?._meta as { jetbrains?: { air?: { fork?: { messageId?: string } } } })?.jetbrains?.air?.fork
            ?.messageId,
        ).toBe("step-1");
        expect(eventsAfterLive.some((e) => e.method === "session/set_mode" && e.params?.modeId === "default")).toBe(
          true,
        );

        const r4 = await collectStream(model, {
          prompt: [
            sys,
            user("store KEY-ALPHA"),
            assistant(r1.text),
            user("[RECALL_KEYS] live rewind"),
            assistant(r3.text),
            user("store KEY-GAMMA"),
          ],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_rewind" },
        });
        expect(r4.text).toContain("ACK:");
        await manager.retire("ses_rewind", false);

        const r5 = await collectStream(model, {
          prompt: [
            sys,
            user("store KEY-ALPHA"),
            assistant(r1.text),
            user("[RECALL_KEYS] live rewind"),
            assistant(r3.text),
            user("[RECALL_KEYS] cold rewind"),
          ],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_rewind" },
        });
        expect(r5.text).toBe("KEYS:KEY-ALPHA");
        expect((await harness.readEvents()).filter((e) => e.method === "session/fork").length).toBe(2);
      } finally {
        await manager.closeAll();
      }
    });
  });

  test("warm in-place compaction (no fork, stray tools blocked, binding dropped), generate fork, and titleModel routing with fallback", async () => {
    await withTempWorkspace(async (dir) => {
      const harness = await createFakeAgyHarness(dir);
      const bindingStore = createMemorySessionBindingStore();
      const { config, profile } = makeConfigAndProfile(dir, harness.binPath);
      const manager = new SessionManager(config, profile, dir, async () => profile, bindingStore);
      const env = { FAKE_AGY_LOG: harness.logPath, FAKE_AGY_STATE: harness.statePath };
      const sys = { role: "system" as const, content: "Base" };

      expect(parseAntigravityTitleModel("anthropic/claude-sonnet", "antigravity-agent:work")).toBeUndefined();
      expect(resolveTitleModel({ ...config, titleModel: "gemini-3-flash#low" }, profile)).toEqual({
        providerID: "antigravity-agent:work",
        id: "gemini-3-flash",
        effort: "low",
      });

      const model = new AntigravityLanguageModel(
        "antigravity-agent:work",
        "gemini-4-neon",
        manager,
        { env },
        false,
        { titleModel: { providerID: "antigravity-agent:work", id: "gemini-3-flash", effort: "low" } },
      );

      try {
        const r1 = await collectStream(model, {
          prompt: [sys, user("store KEY-COMPACT")],
          tools: [readTool],
          headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_c" },
        });
        const primaryBinding = await bindingStore.get(profile.id, "ses_c");
        expect(primaryBinding?.agySessionId).toBeTruthy();

        const genBranch = await collectStream(model, {
          prompt: [sys, user("store KEY-COMPACT"), assistant(r1.text), user("[RECALL_KEYS] side branch")],
          tools: [],
          headers: { [REQUEST_KIND_HEADER]: "generate", [SESSION_ID_HEADER]: "ses_c" },
        });
        expect(genBranch.text).toBe("KEYS:KEY-COMPACT");
        expect((await harness.readEvents()).some((e) => e.method === "session/fork")).toBe(true);

        await harness.clearEvents();

        const compact = await collectStream(model, {
          prompt: [sys, user("store KEY-COMPACT"), assistant(r1.text), user("[STRAY_TOOL] compact now")],
          tools: [],
          headers: { [REQUEST_KIND_HEADER]: "compaction", [SESSION_ID_HEADER]: "ses_c" },
        });
        expect(compact.text).toBe("COMPACT_SUMMARY(stray_isError=true)");
        const compactEvents = await harness.readEvents();
        expect(compactEvents.some((e) => e.method === "session/fork")).toBe(false);
        expect(compactEvents.find((e) => e.method === "session/prompt")?.params?.sessionId).toBe(
          primaryBinding!.agySessionId,
        );
        expect(await bindingStore.get(profile.id, "ses_c")).toBeUndefined();

        const titleOk = await collectStream(model, {
          prompt: [user("Summarize title")],
          tools: [],
          headers: { [REQUEST_KIND_HEADER]: "title" },
        });
        expect(titleOk.text).toContain("ACK:gemini-3-flash:low:");

        const titleFallbackModel = new AntigravityLanguageModel(
          "antigravity-agent:work",
          "gemini-4-neon",
          manager,
          { env: { ...env, FAKE_AGY_MODE: "fail_title" } },
          false,
          { titleModel: { providerID: "antigravity-agent:work", id: "gemini-3-flash", effort: "low" } },
        );
        const titleFallback = await collectStream(titleFallbackModel, {
          prompt: [user("Summarize title fallback")],
          tools: [],
          headers: { [REQUEST_KIND_HEADER]: "title" },
        });
        expect(titleFallback.text).toContain("ACK:gemini-4-neon:");
      } finally {
        await manager.closeAll();
      }
    });
  });

  test("hardening: abort cleanup, stdio >200KB stderr drain, -32601 ID collision, timeout, bridge agent atomicity, and retry hook", async () => {
    await withTempWorkspace(async (dir) => {
      const harness = await createFakeAgyHarness(dir);
      const bindingStore = createMemorySessionBindingStore();
      const { config, profile } = makeConfigAndProfile(dir, harness.binPath);

      const agentPath = await ensureBridgeAgentFile("opencode-bridge", profile);
      const agentContent = await fs.readFile(agentPath, "utf8");
      expect(agentContent).toContain("tools: []");
      expect(agentContent).toContain("excludeDefaultComponents: false");
      expect(agentContent).toContain("mcp_opencode_*");
      expect(agentContent).toContain("manage_task");
      expect(agentContent).not.toContain("You are operating inside OpenCode");
      await Promise.all(Array.from({ length: 4 }, () => ensureBridgeAgentFile("opencode-bridge", profile)));

      const manager = new SessionManager(config, profile, dir, async () => profile, bindingStore);
      const env = { FAKE_AGY_LOG: harness.logPath, FAKE_AGY_STATE: harness.statePath };
      const model = new AntigravityLanguageModel("antigravity-agent:work", "gemini-4-neon", manager, { env });
      try {
        const ac = new AbortController();
        setTimeout(() => ac.abort(), 80);
        await expect(
          collectStream(model, {
            prompt: [user("[HANG_UNTIL_CANCEL]")],
            tools: [readTool],
            abortSignal: ac.signal,
            headers: { [REQUEST_KIND_HEADER]: "primary", [SESSION_ID_HEADER]: "ses_abort" },
          }),
        ).rejects.toThrow(/aborted/i);
        expect(await bindingStore.get(profile.id, "ses_abort")).toBeUndefined();
      } finally {
        await manager.closeAll();
      }

      const spewClient = await AgyAcpClient.start({
        config,
        profile,
        cwd: dir,
        extraEnv: { FAKE_AGY_MODE: "spew" },
      });
      spewClient.close();

      const colClient = await AgyAcpClient.start({
        config,
        profile,
        cwd: dir,
        extraEnv: { FAKE_AGY_MODE: "id_collision" },
      });
      await colClient.newSession({ cwd: dir, mcpServers: [] });
      colClient.close();

      await expect(
        AgyAcpClient.start({
          config,
          profile,
          cwd: dir,
          rpcTimeoutMs: 120,
          extraEnv: { FAKE_AGY_MODE: "hang" },
        }),
      ).rejects.toThrow(/timed out/i);

      await expect(
        AgyAcpClient.start({ config: { ...config, agyPath: "/nonexistent/agy-bin" }, profile, cwd: dir }),
      ).rejects.toThrow();

      let retryHandler: ((e: { error?: unknown; decision?: unknown }) => void) | undefined;
      const fakeCtx = {
        aisdk: { hook: async () => undefined },
        session: {
          hook: async (name: string, fn: (e: { error?: unknown; decision?: unknown }) => void) => {
            if (name === "retry") retryHandler = fn;
          },
          get: async () => undefined,
        },
      } as unknown as Plugin.Context;
      await registerProfileHooks(fakeCtx, profile, manager);
      const runRetry = (error: unknown) => {
        const ev: { error: unknown; decision?: unknown } = { error };
        retryHandler?.(ev);
        return ev.decision;
      };
      expect(runRetry({ statusCode: 429, message: "Quota exceeded" })).toEqual({ retry: false });
      expect(runRetry({ statusCode: 401, message: "Unauthorized" })).toEqual({ retry: false });
      expect(runRetry({ statusCode: 500, message: "Transient" })).toBeUndefined();
    });
  });
});