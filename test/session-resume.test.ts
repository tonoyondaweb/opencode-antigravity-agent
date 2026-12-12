import { describe, expect, test } from "bun:test";
import { resolvePluginConfig, type ProfileConfig } from "../src/config.js";
import { PendingTools } from "../src/mcp/pending.js";
import {
  createMemorySessionBindingStore,
  createPluginSessionBindingStore,
  type PersistedSessionBinding,
} from "../src/session-store.js";
import { SessionManager } from "../src/sessions.js";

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
