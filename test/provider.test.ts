import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { registerProfileProvider } from "../src/provider.js";
import { resolvePluginConfig, type ProfileConfig } from "../src/config.js";

describe("registerProfileProvider", () => {
  test("registers provider with canonical 'google' and cached models", async () => {
    const profile: ProfileConfig = {
      id: "business",
      name: "Antigravity (Business)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-gemini",
      appDataDir: "antigravity-acp",
    };
    const config = resolvePluginConfig({ profiles: [profile] });

    const storage = new Map<string, unknown>([
      [
        "catalog:business:oauth-personal:/tmp/test-gemini:antigravity-acp:::",
        {
          models: [
            {
              id: "gemini-4-neon",
              name: "Gemini 4 Neon",
              efforts: ["low", "medium", "high"],
              contextWindow: 1_000_000,
            },
          ],
          updatedAt: Date.now(),
        },
      ],
    ]);

    const added: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = [];

    const ctx = {
      location: { directory: "/tmp" },
      storage: {
        get: async (key: string) => storage.get(key),
        set: async (key: string, val: unknown) => {
          storage.set(key, val);
        },
      },
      provider: {
        transform: async (fn: (editor: { add: (entry: unknown) => void }) => void) => {
          fn({
            add: (entry) => {
              added.push(entry as { info: Record<string, unknown>; models: Array<Record<string, unknown>> });
            },
          });
        },
        reload: async () => undefined,
      },
    } as unknown as Plugin.Context;

    await registerProfileProvider(ctx, config, profile);

    expect(added).toHaveLength(1);
    expect(added[0]!.info).toMatchObject({
      id: "antigravity-agent:business",
      canonical: "google",
      integrationID: "antigravity-agent:business",
      name: "Antigravity (Business)",
      activation: "enabled",
      package: "aisdk:@opencode/antigravity-agent",
    });
    expect(added[0]!.models).toHaveLength(1);
    expect(added[0]!.models[0]).toMatchObject({
      id: "gemini-4-neon",
      providerID: "antigravity-agent:business",
      name: "Gemini 4 Neon",
    });
  });

  test("throttles warm-cache background probes by TTL while allowing stale and explicit refreshes", async () => {
    const profile: ProfileConfig = {
      id: "business",
      name: "Antigravity (Business)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-gemini",
      appDataDir: "antigravity-acp",
    };
    const config = resolvePluginConfig({ profiles: [profile] });
    const key = "catalog:business:oauth-personal:/tmp/test-gemini:antigravity-acp:::";
    const cachedModels = [
      {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        efforts: ["low", "medium", "high"],
        contextWindow: 1_000_000,
      },
    ];

    let nowMs = 10_000_000;
    let probeCalls = 0;
    let reloadCalls = 0;

    const storage = new Map<string, unknown>([
      [key, { models: cachedModels, updatedAt: nowMs - 5_000 }],
    ]);

    const ctx = {
      location: { directory: "/tmp" },
      storage: {
        get: async (k: string) => storage.get(k),
        set: async (k: string, val: unknown) => {
          storage.set(k, val);
        },
      },
      provider: {
        transform: async (fn: (editor: { add: (entry: unknown) => void }) => void) => {
          fn({ add: () => undefined });
        },
        reload: async () => {
          reloadCalls++;
        },
      },
    } as unknown as Plugin.Context;

    const fakeProbe = async () => {
      probeCalls++;
      return cachedModels;
    };

    // 1. Fresh cache (age 5s < TTL 60m) -> ZERO background probes.
    const { refresh } = await registerProfileProvider(ctx, config, profile, undefined, {
      catalogRefreshTtlMs: 60 * 60_000,
      probe: fakeProbe,
      now: () => nowMs,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(probeCalls).toBe(0);

    // 2. Explicit refresh() always probes immediately and updates updatedAt without reloading unchanged models.
    await refresh();
    expect(probeCalls).toBe(1);
    expect(reloadCalls).toBe(0);
    expect((storage.get(key) as { updatedAt?: number })?.updatedAt).toBe(nowMs);

    // 3. Advance clock past TTL -> startup triggers exactly one background probe and resets updatedAt.
    nowMs += 61 * 60_000;
    await registerProfileProvider(ctx, config, profile, undefined, {
      catalogRefreshTtlMs: 60 * 60_000,
      probe: fakeProbe,
      now: () => nowMs,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(probeCalls).toBe(2);
    expect(reloadCalls).toBe(0);
    expect((storage.get(key) as { updatedAt?: number })?.updatedAt).toBe(nowMs);
  });
});
