import { describe, expect, test } from "bun:test";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { resolvePluginConfig, type PluginConfig, type ProfileConfig } from "../src/config.js";
import { PendingTools } from "../src/mcp/pending.js";
import {
  createMemorySessionBindingStore,
  createPluginSessionBindingStore,
  type PersistedSessionBinding,
} from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";
import { fingerprintPrompt, fingerprintSystemPrompt } from "../src/sync/fingerprint.js";

function expectedProfileKey(profile: ProfileConfig, config: PluginConfig): string {
  return `${profile.id}|${profile.authMode}|${profile.geminiDir ?? ""}|${profile.appDataDir ?? ""}|${profile.gcpProject ?? ""}|${profile.gcpLocation ?? ""}|${config.agyPath}|${config.agentName}`;
}

function makeProfile(id = "default"): ProfileConfig {
  return { id, name: "Default", authMode: "oauth-personal" };
}

function makeFakeLiveSession(
  opencodeSessionId: string,
  agySessionId: string,
  lastActiveAt: number,
  closedLog: string[],
  overrides: Record<string, unknown> = {},
) {
  const pendingTools = new PendingTools();
  const listeners = new Map();
  return {
    opencodeSessionId,
    profileKey: "default::oauth-personal::",
    handle: {
      client: {
        isClosed: false,
        supportsFork: true,
        supportsResume: true,
        cancel: (id: string) => {
          closedLog.push(`cancel:${id}`);
        },
        closeSession: async (id: string) => {
          closedLog.push(`closeSession:${id}`);
        },
        close: () => {
          closedLog.push(`closeClient:${agySessionId}`);
        },
      },
      listeners,
      refCount: 1,
    },
    mcpServer: {
      endpointUrl: "http://127.0.0.1:12345/mcp",
      close: async () => {
        closedLog.push(`closeMcp:${agySessionId}`);
      },
    },
    pendingTools,
    agySessionId,
    bufferedUpdates: [],
    bufferedToolCalls: [],
    lastActiveAt,
    ...overrides,
  };
}

describe("SessionBindingStore", () => {
  test("memory store isolates profiles and supports get/set/delete/clearProfile", async () => {
    const store = createMemorySessionBindingStore();
    const binding: PersistedSessionBinding = {
      version: 1,
      opencodeSessionId: "ses_1",
      agySessionId: "agy_1",
      profileKey: "default::oauth-personal::",
      cwd: "/tmp/proj",
      history: { groups: [], systemHash: "abc", expectingAssistantReply: true },
      lastUsedTokens: 4200,
      updatedAt: 1000,
    };

    await store.set("personal", binding);
    await store.set("business", { ...binding, agySessionId: "agy_biz" });

    expect((await store.get("personal", "ses_1"))?.agySessionId).toBe("agy_1");
    expect((await store.get("business", "ses_1"))?.agySessionId).toBe("agy_biz");

    await store.clearProfile("personal");
    expect(await store.get("personal", "ses_1")).toBeUndefined();
    expect((await store.get("business", "ses_1"))?.agySessionId).toBe("agy_biz");

    await store.delete("business", "ses_1");
    expect(await store.get("business", "ses_1")).toBeUndefined();
  });

  test("plugin storage store persists and clears bindings per profile", async () => {
    const kv = new Map<string, unknown>();
    const fakeStorage = {
      get: async <T>(key: string) => kv.get(key) as T | undefined,
      set: async (key: string, value: unknown) => {
        kv.set(key, value);
      },
      delete: async (key: string) => {
        kv.delete(key);
      },
      keys: async () => [...kv.keys()],
    };

    const store = createPluginSessionBindingStore(fakeStorage as never);
    const binding: PersistedSessionBinding = {
      version: 1,
      opencodeSessionId: "ses_42",
      agySessionId: "agy_42",
      profileKey: "work::oauth-personal::",
      cwd: "/tmp/work",
      history: { groups: [], expectingAssistantReply: true },
      updatedAt: 2000,
    };

    await store.set("work", binding);
    expect((await store.get("work", "ses_42"))?.agySessionId).toBe("agy_42");
    await store.clearProfile("work");
    expect(await store.get("work", "ses_42")).toBeUndefined();
  });
});

describe("SessionManager eviction and binding lifecycle", () => {
  test("resolvePluginConfig defaults idleTimeoutMs to 15 min, maxResidentSessions to 6, and allows 0", () => {
    const def = resolvePluginConfig({});
    expect(def.idleTimeoutMs).toBe(15 * 60_000);
    expect(def.maxResidentSessions).toBe(6);

    const disabled = resolvePluginConfig({ idleTimeoutMs: 0, maxResidentSessions: 0 });
    expect(disabled.idleTimeoutMs).toBe(0);
    expect(disabled.maxResidentSessions).toBe(0);
  });

  test("retire preserves binding by default (for session/resume) and drops it when dropBinding is true", async () => {
    const store = createMemorySessionBindingStore();
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 0, maxResidentSessions: 6 });
    const manager = new SessionManager(config, profile, "/tmp", undefined, store);
    const closed: string[] = [];

    await store.set("default", {
      version: 1,
      opencodeSessionId: "ses_keep",
      agySessionId: "agy_keep",
      profileKey: "default::oauth-personal::",
      cwd: "/tmp",
      history: { groups: [] },
      updatedAt: 1000,
    });

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_keep", makeFakeLiveSession("ses_keep", "agy_keep", 1000, closed));

    await manager.retire("ses_keep");
    expect(live.size).toBe(0);
    expect(closed).toContain("closeSession:agy_keep");
    // Binding survives for future session/resume
    expect((await store.get("default", "ses_keep"))?.agySessionId).toBe("agy_keep");

    // Explicit dropBinding (e.g. session.deleted) removes the binding
    await manager.retire("ses_keep", { dropBinding: true });
    expect(await store.get("default", "ses_keep")).toBeUndefined();
  });

  test("LRU eviction evicts oldest idle session beyond maxResidentSessions while keeping active ones and bindings", async () => {
    const store = createMemorySessionBindingStore();
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 0, maxResidentSessions: 2 });
    const manager = new SessionManager(config, profile, "/tmp", undefined, store);
    const closed: string[] = [];

    for (const id of ["ses_1", "ses_2", "ses_3"]) {
      await store.set("default", {
        version: 1,
        opencodeSessionId: id,
        agySessionId: `agy_${id}`,
        profileKey: "default::oauth-personal::",
        cwd: "/tmp",
        history: { groups: [] },
        updatedAt: 1000,
      });
    }

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_1", makeFakeLiveSession("ses_1", "agy_ses_1", 100, closed));
    live.set("default::ses_2", makeFakeLiveSession("ses_2", "agy_ses_2", 200, closed));
    live.set("default::ses_3", makeFakeLiveSession("ses_3", "agy_ses_3", 300, closed));

    await (manager as unknown as { evictIdleSessionsOverCap: (keepKey: string) => Promise<void> }).evictIdleSessionsOverCap(
      "default::ses_3",
    );

    expect(live.has("default::ses_1")).toBe(false);
    expect(live.has("default::ses_2")).toBe(true);
    expect(live.has("default::ses_3")).toBe(true);
    expect(closed).toContain("closeSession:agy_ses_1");
    // Evicted session's binding is preserved so it can resume cleanly next turn
    expect((await store.get("default", "ses_1"))?.agySessionId).toBe("agy_ses_1");
  });

  test("markIdle cancels and retires sessions with orphaned pending tools immediately (no zombie leak)", async () => {
    const store = createMemorySessionBindingStore();
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 60_000, maxResidentSessions: 6 });
    const manager = new SessionManager(config, profile, "/tmp", undefined, store);
    const closed: string[] = [];

    await store.set("default", {
      version: 1,
      opencodeSessionId: "ses_zombie",
      agySessionId: "agy_zombie",
      profileKey: "default::oauth-personal::",
      cwd: "/tmp",
      history: { groups: [] },
      updatedAt: 1000,
    });

    const fake = makeFakeLiveSession("ses_zombie", "agy_zombie", 100, closed);
    const toolPromise = fake.pendingTools.enqueue("execute", { code: "return 1;" });
    expect(fake.pendingTools.hasPending).toBe(true);

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_zombie", fake);

    manager.markIdle("ses_zombie");
    const toolResult = await toolPromise;
    expect(toolResult.isError).toBe(true);

    // Wait briefly for the locked retirement inside markIdle to finish
    await new Promise((r) => setTimeout(r, 20));

    expect(live.has("default::ses_zombie")).toBe(false);
    expect(closed).toContain("cancel:agy_zombie");
    expect(closed).toContain("closeSession:agy_zombie");
    expect(closed).toContain("closeClient:agy_zombie");
    expect(closed).toContain("closeMcp:agy_zombie");
    // Corrupt mid-turn binding is dropped so it cannot be resumed in a dirty state
    expect(await store.get("default", "ses_zombie")).toBeUndefined();
  });

  test("markIdle does not disturb an actively streaming session", async () => {
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 60_000, maxResidentSessions: 6 });
    const manager = new SessionManager(config, profile, "/tmp");
    const closed: string[] = [];
    const fake = makeFakeLiveSession("ses_streaming", "agy_streaming", 100, closed, {
      activeStep: { onUpdate: () => undefined, onToolCall: () => undefined },
    });
    const toolPromise = fake.pendingTools.enqueue("execute", { code: "return 1;" });

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_streaming", fake);

    manager.markIdle("ses_streaming");
    await new Promise((r) => setTimeout(r, 20));

    expect(live.has("default::ses_streaming")).toBe(true);
    expect(fake.pendingTools.hasPending).toBe(true);
    expect(closed).toEqual([]);

    fake.pendingTools.cancelAll("cleanup");
    await toolPromise;
  });
});

describe("In-place compaction cache preservation", () => {
  test("compaction runs in-place on live parent agySessionId without calling forkSession, guards stray tools, and retires + drops binding", async () => {
    const store = createMemorySessionBindingStore();
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 60_000, maxResidentSessions: 6 });
    const pKey = expectedProfileKey(profile, config);
    const manager = new SessionManager(config, profile, "/tmp", undefined, store);
    const closed: string[] = [];
    const calls: string[] = [];
    let promptBlocks: Array<{ type: string; text?: string }> = [];
    let strayToolResult: { isError?: boolean; content: Array<{ type: string; text?: string }> } | undefined;

    const priorPrompt: LanguageModelV3Prompt = [
      { role: "system", content: "Primary agent system prompt" },
      { role: "user", content: [{ type: "text", text: "Hello world" }] },
    ];
    const history = {
      groups: fingerprintPrompt(priorPrompt),
      systemHash: fingerprintSystemPrompt(priorPrompt),
      expectingAssistantReply: true,
    };

    await store.set("default", {
      version: 1,
      opencodeSessionId: "ses_compact",
      agySessionId: "agy_parent_1",
      profileKey: pKey,
      cwd: "/tmp",
      history,
      lastUsedTokens: 45_000,
      updatedAt: 1000,
    });

    const fake = makeFakeLiveSession("ses_compact", "agy_parent_1", 1000, closed, {
      profileKey: pKey,
      currentModelId: "gemini-4-neon",
      currentEffort: "medium",
      history,
      lastUsedTokens: 45_000,
    });
    const fakeClient = fake.handle.client as Record<string, unknown>;
    fakeClient.forkSession = async () => {
      calls.push("forkSession");
      throw new Error("forkSession must not be called for compaction");
    };
    fakeClient.setConfigOption = async (sid: string, opt: string, val: string) => {
      calls.push(`setConfig:${sid}:${opt}:${val}`);
    };
    fakeClient.prompt = async (sid: string, blocks: Array<{ type: string; text?: string }>) => {
      calls.push(`prompt:${sid}`);
      promptBlocks = blocks;
      // Simulate the model attempting a stray tool call during compaction
      strayToolResult = await fake.pendingTools.enqueue("run_shell", { command: "ls" });
      const listener = fake.handle.listeners.get(sid);
      listener?.({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "## Summary\nAll work summarized." },
      });
      return {
        stopReason: "end_turn",
        usage: {
          inputTokens: 1200,
          cachedReadTokens: 44_000,
          cachedWriteTokens: 0,
          outputTokens: 320,
          totalTokens: 45_520,
        },
      };
    };

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_compact", fake);

    const emitted: LanguageModelV3StreamPart[] = [];
    const compactionPrompt: LanguageModelV3Prompt = [
      { role: "system", content: "You are a compaction summarizer." },
      { role: "user", content: [{ type: "text", text: "Hello world" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi there!" }] },
      { role: "user", content: [{ type: "text", text: "Summarize the conversation." }] },
    ];

    await manager.runTurn({
      sourceSessionId: "ses_compact",
      kind: "compaction",
      modelId: "gemini-4-neon",
      effort: "medium",
      prompt: compactionPrompt,
      tools: [],
      emit: (part) => emitted.push(part),
      signal: new AbortController().signal,
    });

    // Must run directly on parent agySessionId without calling forkSession or redundant setConfigOption
    expect(calls).toEqual(["prompt:agy_parent_1"]);
    // Stray tool call must be immediately rejected with isError and never emitted to OpenCode
    expect(strayToolResult?.isError).toBe(true);
    expect(emitted.some((p) => p.type === "tool-call")).toBe(false);
    // Compaction instructions and prompt must be included
    const joinedBlocks = promptBlocks.map((b) => b.text ?? "").join("\n");
    expect(joinedBlocks).toContain("<compaction_instructions>");
    expect(joinedBlocks).toContain("You are a compaction summarizer.");
    expect(joinedBlocks).toContain("Summarize the conversation.");
    // Real warm cache hit usage must be propagated
    const finish = emitted.find((p) => p.type === "finish");
    expect(finish?.type).toBe("finish");
    if (finish?.type === "finish") {
      expect(finish.usage.inputTokens.cacheRead).toBe(44_000);
      expect(finish.usage.inputTokens.noCache).toBe(1200);
      expect(finish.usage.outputTokens.total).toBe(320);
    }
    // Parent session must be retired and binding dropped immediately after compaction
    expect(live.has("default::ses_compact")).toBe(false);
    expect(closed).toContain("closeSession:agy_parent_1");
    expect(closed).toContain("closeClient:agy_parent_1");
    expect(closed).toContain("closeMcp:agy_parent_1");
    expect(await store.get("default", "ses_compact")).toBeUndefined();
  });

  test("compaction forwards intermediate cross-provider turns (catch-up) and preserves shared client refCount", async () => {
    const store = createMemorySessionBindingStore();
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 60_000, maxResidentSessions: 6 });
    const pKey = expectedProfileKey(profile, config);
    const manager = new SessionManager(config, profile, "/tmp", undefined, store);
    const closed: string[] = [];
    let promptBlocks: Array<{ type: string; text?: string }> = [];

    const priorPrompt: LanguageModelV3Prompt = [
      { role: "system", content: "Primary system" },
      { role: "user", content: [{ type: "text", text: "Turn 1 on Antigravity" }] },
    ];
    const history = {
      groups: fingerprintPrompt(priorPrompt),
      systemHash: fingerprintSystemPrompt(priorPrompt),
      expectingAssistantReply: true,
    };

    const fake = makeFakeLiveSession("ses_shared", "agy_shared", 1000, closed, {
      profileKey: pKey,
      currentModelId: "gemini-4-neon",
      history,
    });
    // Simulate a forked sibling OpenCode session still sharing the same AgyAcpClient process
    fake.handle.refCount = 2;
    const fakeClient = fake.handle.client as Record<string, unknown>;
    fakeClient.prompt = async (sid: string, blocks: Array<{ type: string; text?: string }>) => {
      promptBlocks = blocks;
      const listener = fake.handle.listeners.get(sid);
      listener?.({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Summary including turn 2." },
      });
      return { stopReason: "end_turn" };
    };

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_shared", fake);

    await manager.runTurn({
      sourceSessionId: "ses_shared",
      kind: "compaction",
      modelId: "gemini-4-neon",
      prompt: [
        { role: "system", content: "Compaction system" },
        { role: "user", content: [{ type: "text", text: "Turn 1 on Antigravity" }] },
        { role: "assistant", content: [{ type: "text", text: "Reply 1" }] },
        { role: "user", content: [{ type: "text", text: "Turn 2 on another provider" }] },
        { role: "assistant", content: [{ type: "text", text: "Reply 2 from other provider" }] },
        { role: "user", content: [{ type: "text", text: "Compact everything." }] },
      ],
      tools: [],
      emit: () => undefined,
      signal: new AbortController().signal,
    });

    const joined = promptBlocks.map((b) => b.text ?? "").join("\n");
    expect(joined).toContain("Turn 2 on another provider");
    expect(joined).toContain("Reply 2 from other provider");
    expect(joined).toContain("Compact everything.");
    expect(joined).not.toContain("Turn 1 on Antigravity");

    // Parent session is closed, refCount decremented to 1, and shared subprocess stays alive
    expect(closed).toContain("closeSession:agy_shared");
    expect(closed).not.toContain("closeClient:agy_shared");
    expect(fake.handle.refCount).toBe(1);
  });

  test("aborted/failed in-place compaction still retires parent and drops binding cleanly", async () => {
    const store = createMemorySessionBindingStore();
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 60_000, maxResidentSessions: 6 });
    const pKey = expectedProfileKey(profile, config);
    const manager = new SessionManager(config, profile, "/tmp", undefined, store);
    const closed: string[] = [];

    await store.set("default", {
      version: 1,
      opencodeSessionId: "ses_fail",
      agySessionId: "agy_fail",
      profileKey: pKey,
      cwd: "/tmp",
      history: { groups: [] },
      updatedAt: 1000,
    });

    const fake = makeFakeLiveSession("ses_fail", "agy_fail", 1000, closed, {
      profileKey: pKey,
      currentModelId: "gemini-4-neon",
    });
    (fake.handle.client as Record<string, unknown>).prompt = async () => {
      throw new Error("Simulated backend error");
    };

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_fail", fake);

    await expect(
      manager.runTurn({
        sourceSessionId: "ses_fail",
        kind: "compaction",
        modelId: "gemini-4-neon",
        prompt: [{ role: "user", content: [{ type: "text", text: "Compact" }] }],
        tools: [],
        emit: () => undefined,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Simulated backend error");

    expect(live.has("default::ses_fail")).toBe(false);
    expect(closed).toContain("closeSession:agy_fail");
    expect(await store.get("default", "ses_fail")).toBeUndefined();
  });

  test("non-compaction generate branch still uses session/fork and preserves live parent session", async () => {
    const profile = makeProfile("default");
    const config = resolvePluginConfig({ idleTimeoutMs: 60_000, maxResidentSessions: 6 });
    const pKey = expectedProfileKey(profile, config);
    const manager = new SessionManager(config, profile, "/tmp");
    const closed: string[] = [];
    const calls: string[] = [];

    const fake = makeFakeLiveSession("ses_gen", "agy_gen_parent", 1000, closed, {
      profileKey: pKey,
      currentModelId: "gemini-4-neon",
    });
    const fakeClient = fake.handle.client as Record<string, unknown>;
    fakeClient.forkSession = async () => {
      calls.push("forkSession");
      return { sessionId: "agy_gen_fork" };
    };
    fakeClient.setConfigOption = async () => undefined;
    fakeClient.prompt = async (sid: string) => {
      calls.push(`prompt:${sid}`);
      return { stopReason: "end_turn" };
    };

    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    live.set("default::ses_gen", fake);

    await manager.runTurn({
      sourceSessionId: "ses_gen",
      kind: "generate",
      modelId: "gemini-4-neon",
      prompt: [{ role: "user", content: [{ type: "text", text: "Generate suggestion" }] }],
      tools: [],
      emit: () => undefined,
      signal: new AbortController().signal,
    });

    expect(calls).toEqual(["forkSession", "prompt:agy_gen_fork"]);
    expect(closed).toContain("closeSession:agy_gen_fork");
    expect(closed).not.toContain("closeSession:agy_gen_parent");
    expect(live.has("default::ses_gen")).toBe(true);
    expect(fake.handle.refCount).toBe(1);
  });
});
