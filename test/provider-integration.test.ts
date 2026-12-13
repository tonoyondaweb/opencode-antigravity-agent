import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APICallError, type LanguageModelV3Prompt } from "@ai-sdk/provider";
import type { Plugin } from "@opencode/plugin";
import { classifyAgyError, parseRetryAfterMs, toAntigravityApiError } from "../src/acp/errors.js";
import { parseProbedModels } from "../src/acp/probe.js";
import {
  applyRuntimeOverrides,
  extractProviderRuntimeOverrides,
  hasExplicitProfileConfig,
  PROVIDER_PACKAGE,
  resolvePluginConfig,
  type ProfileConfig,
} from "../src/config.js";
import { registerProfileHooks } from "../src/hooks.js";
import {
  ensureConfiguredProfileConnection,
  isSafeManagedProfileDir,
  MANAGED_PROFILES_ROOT,
  registerProfileIntegration,
  resolveActiveProfileWithConnection,
} from "../src/integration.js";
import { convertPromptSliceToAcp, extractTrailingToolResults } from "../src/language-model/convert-prompt.js";
import { AntigravityLanguageModel } from "../src/language-model/model.js";
import { registerProfileProvider } from "../src/provider.js";
import type { SessionManager } from "../src/sessions.js";

function createMockCtx(opts?: {
  storage?: Map<string, unknown>;
  refProviders?: Map<string, { models: Map<string, unknown> }>;
  activeConnection?: unknown;
  resolvedCredential?: unknown;
  existingConnections?: unknown[];
}) {
  const storage = opts?.storage ?? new Map<string, unknown>();
  const addedProviders: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = [];
  const statusReports: Array<{ integrationID: string; connection: unknown; status: unknown }> = [];
  const connectedExternal: Array<Record<string, unknown>> = [];
  const registeredMethods: Array<Record<string, unknown>> = [];
  const providerTransformFns: Array<(editor: unknown) => void> = [];
  const modelTransformFns: Array<(editor: unknown) => void> = [];
  let reloadCalls = 0;

  const ctx = {
    location: { directory: "/tmp" },
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: unknown) => {
        storage.set(k, v);
      },
    },
    provider: {
      transform: async (fn: (editor: unknown) => void) => {
        providerTransformFns.push(fn);
        const providersMap = new Map<string, { info: Record<string, unknown>; models: Map<string, Record<string, unknown>> }>();
        if (opts?.refProviders) {
          for (const [id, val] of opts.refProviders) {
            providersMap.set(id, { info: { id }, models: val.models as Map<string, Record<string, unknown>> });
          }
        }
        fn({
          providers: providersMap,
          get: (id: string) => providersMap.get(id),
          update: (id: string, cb: (p: Record<string, unknown>) => void) => {
            const p = providersMap.get(id);
            if (p) cb(p.info);
          },
          add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
            addedProviders.push(entry);
            providersMap.set(String(entry.info.id), {
              info: entry.info,
              models: new Map(entry.models.map((m) => [String(m.id), m])),
            });
          },
        });
      },
      reload: async () => {
        reloadCalls++;
      },
    },
    model: {
      transform: async (fn: (editor: unknown) => void) => {
        modelTransformFns.push(fn);
      },
    },
    integration: {
      transform: async (
        fn: (editor: {
          update: (id: string, cb: (i: Record<string, unknown>) => void) => void;
          method: { update: (entry: Record<string, unknown>) => void };
        }) => void,
      ) => {
        fn({
          update: () => undefined,
          method: {
            update: (entry) => {
              registeredMethods.push(entry);
            },
          },
        });
      },
      connection: {
        active: async () => opts?.activeConnection,
        resolve: async () => opts?.resolvedCredential ?? opts?.activeConnection,
        status: async (payload: { integrationID: string; connection: unknown; status: unknown }) => {
          statusReports.push(payload);
        },
      },
      get: async () =>
        opts?.existingConnections ? { connections: opts.existingConnections } : { connections: [] },
      connect: {
        external: async (payload: Record<string, unknown>) => {
          connectedExternal.push(payload);
        },
      },
    },
    aisdk: { hook: async () => undefined },
    session: { hook: async () => undefined, get: async () => undefined },
  } as unknown as Plugin.Context;

  return {
    ctx,
    storage,
    addedProviders,
    statusReports,
    connectedExternal,
    registeredMethods,
    providerTransformFns,
    modelTransformFns,
    getReloadCalls: () => reloadCalls,
  };
}

describe("Provider, Integration, Cache-Warming, & Error Contracts", () => {
  test("provider registration: auto activation on blank profile, TTL probe throttling, needs_auth reporting, metadata, limits, and billed vs subscription cost", async () => {
    // 1. Fresh unconfigured profile uses activation 'auto' and skips blocking startup probe
    const blankConfig = resolvePluginConfig({});
    const blankProfile = blankConfig.profiles[0]!;
    expect(hasExplicitProfileConfig(blankProfile)).toBe(false);
    let blankProbes = 0;
    const blankMock = createMockCtx();
    await registerProfileProvider(blankMock.ctx, blankConfig, blankProfile, undefined, {
      probe: async () => {
        blankProbes++;
        return [];
      },
    });
    expect(blankMock.addedProviders[0]?.info.activation).toBe("auto");
    expect(blankProbes).toBe(0);

    // 2. Configured profile: canonical metadata, billed vs subscription cost, limits, compatibility, TTL throttle, needs_auth
    const subProfile: ProfileConfig = {
      id: "business",
      name: "Antigravity (Business)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-biz",
      appDataDir: "antigravity-acp",
    };
    const billedProfile: ProfileConfig = {
      id: "api",
      name: "Antigravity (API)",
      authMode: "gemini-api-key",
      geminiApiKey: "AIza-test",
    };
    const config = resolvePluginConfig({ profiles: [subProfile, billedProfile] });
    const refGoogle = new Map([
      [
        "gemini-2.5-pro",
        {
          family: "gemini",
          time: { released: 1742860800000 },
          cost: [{ input: 1.25, output: 10 }],
          limit: { context: 1_048_576, input: 1_000_000, output: 65_536 },
        },
      ],
    ]);

    let nowMs = 10_000_000;
    let probeCalls = 0;
    const catalogKey = "catalog:business:oauth-personal:/tmp/test-biz:antigravity-acp:::ext_1";
    const cachedModels = [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", efforts: ["low", "high"], contextWindow: 1_048_576 },
    ];
    const subMock = createMockCtx({
      storage: new Map([[catalogKey, { models: cachedModels, updatedAt: nowMs - 5_000 }]]),
      refProviders: new Map([["google", { models: refGoogle }]]),
      activeConnection: { type: "external", id: "ext_1", methodID: "agy-configured", label: "Business" },
    });

    const handle = await registerProfileProvider(
      subMock.ctx,
      config,
      subProfile,
      () => resolveActiveProfileWithConnection(subMock.ctx, subProfile),
      {
      catalogRefreshTtlMs: 60 * 60_000,
      now: () => nowMs,
      probe: async () => {
        probeCalls++;
        if (probeCalls === 1) throw new Error("Not authenticated — please login");
        return cachedModels;
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(probeCalls).toBe(0); // Fresh cache -> zero startup background probe

    const registeredModel = subMock.addedProviders[0]?.models[0] as Record<string, unknown>;
    expect(subMock.addedProviders[0]?.info).toMatchObject({
      id: "antigravity-agent:business",
      canonical: "google",
      activation: "enabled",
    });
    expect(registeredModel).toMatchObject({
      type: "chat",
      family: "gemini",
      cost: [], // Subscription profile keeps cost empty
      settings: { compaction: { type: "summary" }, cache: { ttl: "30m", warming: false } },
      compatibility: { supportsEffortUpdates: true, supportsSystemUpdates: true, streamUsage: true },
    });
    expect((registeredModel.capabilities as { input?: readonly string[] })?.input).toContain("pdf");
    expect((registeredModel.limit as Record<string, number>)?.output).toBe(65_536);

    // Explicit refresh fails -> reports needs_auth; next refresh succeeds -> clears status
    await handle.refresh();
    expect(subMock.statusReports.some((s) => (s.status as { status?: string })?.status === "needs_auth")).toBe(true);
    await handle.refresh();
    expect(subMock.statusReports.at(-1)?.status).toBeUndefined();

    // Billed profile inherits reference cost
    const billedMock = createMockCtx({ refProviders: new Map([["google", { models: refGoogle }]]) });
    await registerProfileProvider(billedMock.ctx, config, billedProfile, undefined, {
      probe: async () => cachedModels,
    });
    expect((billedMock.addedProviders[0]?.models[0] as { cost?: unknown[] })?.cost).toEqual([
      { input: 1.25, output: 10 },
    ]);

    // parseProbedModels fallback when availableModels is absent
    const fallbackParsed = parseProbedModels(
      {
        sessionId: "s",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-carbon",
            options: [
              { value: "gemini-4-carbon", name: "Carbon" },
              { value: "gemini-pro-orchestrator", name: "Orchestrator" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
          },
        ],
      },
      1_000_000,
    );
    expect(fallbackParsed.map((m) => m.id)).toEqual(["gemini-4-carbon"]);
    expect(fallbackParsed[0]?.efforts).toEqual(["low", "high"]);
  });

  test("enforces allowCacheWarming: false across overlays and blocks explicit warming requests unless opted in", async () => {
    const profile: ProfileConfig = {
      id: "warm",
      name: "Antigravity (Warm)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-warm",
    };
    const config = resolvePluginConfig({ profiles: [profile] });
    const mock = createMockCtx();
    await registerProfileProvider(mock.ctx, config, profile, undefined, {
      probe: async () => [{ id: "gemini-4-neon", name: "Neon", efforts: ["high"], contextWindow: 1_000_000 }],
    });

    // Simulate a late config overlay flipping cache.warming = true; model transform & provider guard force it back to false
    const providerInfo = { id: "antigravity-agent:warm", settings: { cache: { warming: true } } };
    const modelEntry = { id: "gemini-4-neon", settings: { cache: { ttl: "30m", warming: true } } };
    (mock.ctx.provider as unknown as { list: () => Promise<unknown[]> }).list = async () => [providerInfo];
    const handle = await registerProfileProvider(mock.ctx, config, profile, undefined, {
      probe: async () => [{ id: "gemini-4-neon", name: "Neon", efforts: ["high"], contextWindow: 1_000_000 }],
    });
    await handle.enforceCacheWarming();
    for (const fn of mock.providerTransformFns) {
      fn({
        add: () => undefined,
        get: () => undefined,
        update: (id: string, cb: (p: unknown) => void) => {
          if (id === "antigravity-agent:warm") cb(providerInfo);
        },
      });
    }
    mock.modelTransformFns.at(-1)!({
      list: (id: string) => (id === "antigravity-agent:warm" ? [modelEntry] : []),
      update: (id: string, mid: string, cb: (m: unknown) => void) => {
        if (id === "antigravity-agent:warm" && mid === "gemini-4-neon") cb(modelEntry);
      },
    });
    expect(providerInfo.settings.cache.warming).toBe(false);
    expect(modelEntry.settings.cache.warming).toBe(false);

    // LanguageModel blocks explicit warming requests when allowCacheWarming is false
    let runTurnCalls = 0;
    const okSessions = {
      runTurn: async () => {
        runTurnCalls++;
      },
    } as unknown as SessionManager;
    const blockedModel = new AntigravityLanguageModel("antigravity-agent:warm", "gemini-4-neon", okSessions);
    await expect(
      blockedModel.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
        headers: { "x-opencode-warming": "true" },
      }),
    ).rejects.toThrow(/cache warming/i);
    expect(runTurnCalls).toBe(0);
  });

  test("integration auth methods, Vertex/env/configured-profile resolution, revoke directory safety, and singleflight dedup", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-integ-"));
    const managedSubdir = path.join(MANAGED_PROFILES_ROOT, `test-revoke-${Date.now()}`);
    try {
      const staticProfiles: ProfileConfig[] = [
        { id: "static", name: "Static", authMode: "oauth-personal", geminiDir: tmpDir },
      ];
      expect(isSafeManagedProfileDir(managedSubdir, staticProfiles)).toBe(true);
      expect(isSafeManagedProfileDir(tmpDir, staticProfiles)).toBe(false);
      expect(isSafeManagedProfileDir(MANAGED_PROFILES_ROOT, staticProfiles)).toBe(false);

      const profile: ProfileConfig = {
        id: "biz",
        name: "Antigravity (Biz)",
        label: "Biz",
        authMode: "oauth-personal",
        geminiDir: tmpDir,
      };
      const config = resolvePluginConfig({ profiles: [profile] });
      const mock = createMockCtx();
      await registerProfileIntegration(mock.ctx, config, profile);
      const methodDescriptors = mock.registeredMethods.map(
        (m) => (m.method as { id?: string; type?: string }).id ?? (m.method as { type?: string }).type,
      );
      expect(methodDescriptors).toEqual(
        expect.arrayContaining(["agy-oauth-google", "key", "env", "agy-vertex", "agy-configured"]),
      );

      // Concurrent ensureConfiguredProfileConnection deduplicates to 1 external connect, and never recreates after disconnect
      await Promise.all([
        ensureConfiguredProfileConnection(mock.ctx, profile),
        ensureConfiguredProfileConnection(mock.ctx, profile),
      ]);
      expect(mock.connectedExternal).toHaveLength(1);
      await ensureConfiguredProfileConnection(mock.ctx, profile);
      expect(mock.connectedExternal).toHaveLength(1);

      // Skips connect when integration already has connections
      const alreadyMock = createMockCtx({ existingConnections: [{ id: "existing_1" }] });
      await ensureConfiguredProfileConnection(alreadyMock.ctx, profile);
      expect(alreadyMock.connectedExternal).toHaveLength(0);

      // resolveActiveProfileWithConnection supports Vertex external form values and env credentials
      const vertexMock = createMockCtx({
        activeConnection: { type: "credential", id: "cred_v", methodID: "agy-vertex" },
        resolvedCredential: {
          type: "external",
          methodID: "agy-vertex",
          values: { gcpProject: "my-gcp-project", gcpLocation: "us-central1" },
        },
      });
      const vertexResolved = await resolveActiveProfileWithConnection(vertexMock.ctx, profile);
      expect(vertexResolved.profile.authMode).toBe("agent-platform");
      expect(vertexResolved.profile.gcpProject).toBe("my-gcp-project");
      expect(vertexResolved.profile.gcpLocation).toBe("us-central1");

      const prevKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = "test-env-key";
      try {
        const envMock = createMockCtx({ activeConnection: { type: "env", name: "GEMINI_API_KEY" } });
        const envResolved = await resolveActiveProfileWithConnection(envMock.ctx, profile);
        expect(envResolved.profile.authMode).toBe("gemini-api-key");
        expect(envResolved.profile.geminiApiKey).toBe("test-env-key");
      } finally {
        if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
        else process.env.GEMINI_API_KEY = prevKey;
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("runtime overrides, APICallError classification + Retry-After, and PDF resource blocks", async () => {
    const baseConfig = resolvePluginConfig({});
    const baseProfile = baseConfig.profiles[0]!;
    const overrides = extractProviderRuntimeOverrides({
      settings: {
        configDir: "/tmp/custom-gemini-dir",
        project: "vertex-proj-1",
        location: "us-east5",
        eagerMcpTools: false,
        includeOrchestratorModels: true,
        timeout: 45_000,
        env: { HTTP_PROXY: "http://127.0.0.1:8080" },
      },
    });
    const applied = applyRuntimeOverrides(baseConfig, baseProfile, overrides);
    expect(applied.profile.authMode).toBe("agent-platform");
    expect(applied.profile.gcpProject).toBe("vertex-proj-1");
    expect(applied.config.eagerMcpTools).toBe(false);
    expect(applied.config.includeOrchestratorModels).toBe(true);
    expect(applied.rpcTimeoutMs).toBe(45_000);
    expect(applied.extraEnv).toEqual({ HTTP_PROXY: "http://127.0.0.1:8080" });

    // APICallError classification
    expect(parseRetryAfterMs("Rate limit exceeded. Retry after 1m 30s.")).toBe(90_000);
    expect(parseRetryAfterMs("Quota exhausted", { retryDelay: "45s" })).toBe(45_000);
    const rateErr = toAntigravityApiError(
      new Error("ACP error -32000: RESOURCE_EXHAUSTED: rate limit reached, retry in 42s"),
      { providerId: "antigravity-agent", modelId: "gemini-4-neon" },
    );
    expect(APICallError.isInstance(rateErr)).toBe(true);
    expect(rateErr.statusCode).toBe(429);
    expect(rateErr.responseHeaders?.["retry-after"]).toBe("42");
    expect(classifyAgyError(new Error("Unauthorized: token expired")).kind).toBe("auth");

    // PDF file blocks in user turns & tool results
    const pdfBytes = Buffer.from("%PDF-1.4 test");
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "Summarize PDF" },
          { type: "file", data: pdfBytes, mediaType: "application/pdf", filename: "doc.pdf" },
        ],
      },
    ];
    const blocks = convertPromptSliceToAcp(prompt, 0);
    expect(blocks[1]).toMatchObject({
      type: "resource",
      resource: { mimeType: "application/pdf", blob: pdfBytes.toString("base64") },
    });

    const toolPdf: LanguageModelV3Prompt = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc_pdf",
            toolName: "read",
            output: {
              type: "content",
              value: [{ type: "file-data", data: pdfBytes.toString("base64"), mediaType: "application/pdf" }],
            },
          },
        ],
      },
    ];
    expect(extractTrailingToolResults(toolPdf)[0]?.result.content[0]).toMatchObject({
      type: "resource",
      resource: { mimeType: "application/pdf" },
    });

    // Hooks wire runtime overrides cleanly into aisdk("sdk")
    let sdkHandler:
      | ((e: { package: string; model: { providerID: string }; options?: Record<string, unknown>; sdk?: unknown }) => void)
      | undefined;
    const hookCtx = {
      aisdk: {
        hook: async (
          _name: string,
          fn: (e: { package: string; model: { providerID: string }; options?: Record<string, unknown>; sdk?: unknown }) => void,
        ) => {
          sdkHandler = fn;
        },
      },
      session: { hook: async () => undefined, get: async () => undefined },
    } as unknown as Plugin.Context;
    await registerProfileHooks(hookCtx, baseProfile, {} as SessionManager);
    const ev: {
      package: string;
      model: { providerID: string };
      options?: Record<string, unknown>;
      sdk?: { languageModel: (id: string) => unknown };
    } = {
      package: PROVIDER_PACKAGE,
      model: { providerID: "antigravity-agent" },
      options: { settings: { project: "p1" } },
    };
    sdkHandler?.(ev);
    expect(ev.sdk?.languageModel("gemini-4-neon")).toBeInstanceOf(AntigravityLanguageModel);
  });
});