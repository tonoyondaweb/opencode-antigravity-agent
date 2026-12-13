import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { APICallError, type LanguageModelV3Prompt } from "@ai-sdk/provider";
import type { Plugin } from "@opencode/plugin";
import {
  classifyAgyError,
  parseRetryAfterMs,
  toAntigravityApiError,
} from "../src/acp/errors.js";
import {
  applyRuntimeOverrides,
  extractProviderRuntimeOverrides,
  hasExplicitProfileConfig,
  isCacheWarmingAllowed,
  resolvePluginConfig,
  type ProfileConfig,
} from "../src/config.js";
import { registerProfileHooks } from "../src/hooks.js";
import {
  buildNeedsAuthStatus,
  ensureConfiguredProfileConnection,
  ENV_API_KEY_NAMES,
  isSafeManagedProfileDir,
  MANAGED_PROFILES_ROOT,
  METHOD_CONFIGURED_PROFILE,
  METHOD_EXTERNAL_VERTEX,
  METHOD_OAUTH_GOOGLE,
  registerProfileIntegration,
  resolveActiveProfileWithConnection,
  VERTEX_LOCATION_OPTIONS,
} from "../src/integration.js";
import {
  convertPromptSliceToAcp,
  extractTrailingToolResults,
} from "../src/language-model/convert-prompt.js";
import { AntigravityLanguageModel } from "../src/language-model/model.js";
import {
  DEFAULT_CACHE_TTL,
  DEFAULT_MODEL_RELEASED_MS,
  DEFAULT_OUTPUT_LIMIT_CLAUDE,
  DEFAULT_OUTPUT_LIMIT_GEMINI,
  inferModelFamily,
  inferModelInputLimit,
  inferModelOutputLimit,
  registerProfileProvider,
} from "../src/provider.js";
import type { SessionManager } from "../src/sessions.js";

describe("UX Parity: Auth, Connection Lifecycle, and Forms", () => {
  test("fresh unconfigured profile uses activation 'auto' and skips blocking startup probe", async () => {
    const config = resolvePluginConfig({});
    const profile = config.profiles[0]!;
    expect(hasExplicitProfileConfig(profile)).toBe(false);

    let probeCalls = 0;
    const added: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = [];

    const ctx = {
      location: { directory: "/tmp" },
      storage: {
        get: async () => undefined,
        set: async () => undefined,
      },
      provider: {
        transform: async (fn: (editor: { add: (e: unknown) => void }) => void) => {
          fn({
            add: (entry) =>
              added.push(entry as { info: Record<string, unknown>; models: Array<Record<string, unknown>> }),
          });
        },
        reload: async () => undefined,
      },
    } as unknown as Plugin.Context;

    await registerProfileProvider(ctx, config, profile, async () => ({ profile }), {
      probe: async () => {
        probeCalls++;
        return [];
      },
    });

    expect(probeCalls).toBe(0);
    expect(added).toHaveLength(1);
    expect(added[0]!.info.activation).toBe("auto");
    expect(added[0]!.models).toHaveLength(0);
  });

  test("reports needs_auth when probe fails and clears it when probe succeeds", async () => {
    const profile: ProfileConfig = {
      id: "business",
      name: "Antigravity (Business)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-business",
    };
    const config = resolvePluginConfig({ profiles: [profile] });
    const connection = { type: "credential" as const, id: "cred_1", label: "Business", method: "oauth" as const };
    const statusCalls: Array<{ integrationID: string; status: unknown }> = [];
    const storage = new Map<string, unknown>();

    const ctx = {
      location: { directory: "/tmp" },
      storage: {
        get: async (k: string) => storage.get(k),
        set: async (k: string, v: unknown) => {
          storage.set(k, v);
        },
      },
      integration: {
        connection: {
          status: async (input: { integrationID: string; status: unknown }) => {
            statusCalls.push(input);
          },
        },
      },
      provider: {
        transform: async (fn: (editor: { add: (e: unknown) => void }) => void) => {
          fn({ add: () => undefined });
        },
        reload: async () => undefined,
      },
    } as unknown as Plugin.Context;

    let shouldFail = true;
    const { refresh } = await registerProfileProvider(
      ctx,
      config,
      profile,
      async () => ({ profile, connection: connection as never }),
      {
        probe: async () => {
          if (shouldFail) {
            const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
            throw err;
          }
          return [
            {
              id: "gemini-4-neon",
              name: "Gemini 4 Neon",
              efforts: ["low", "high"],
              contextWindow: 1_000_000,
            },
          ];
        },
      },
    );

    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]!.status).toMatchObject({
      status: "needs_auth",
      url: "https://antigravity.google",
    });

    shouldFail = false;
    await refresh();
    expect(statusCalls).toHaveLength(2);
    expect(statusCalls[1]!.status).toBeUndefined();
  });

  test("registers env method, polished Vertex form with region options, revoke hook, and configured profile method", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-revoke-test-"));
    const managedSubdir = path.join(MANAGED_PROFILES_ROOT, `test-revoke-${Date.now()}`);
    const staticDir = path.join(tmpRoot, "static-profile");
    await fs.mkdir(staticDir, { recursive: true });

    const profile: ProfileConfig = {
      id: "business",
      name: "Antigravity (Business)",
      label: "Business",
      authMode: "oauth-personal",
      geminiDir: staticDir,
    };
    const config = resolvePluginConfig({ profiles: [profile] });

    const registeredMethods: Array<Record<string, unknown>> = [];
    const ctx = {
      location: { directory: "/tmp" },
      integration: {
        transform: async (
          fn: (editor: {
            update: (id: string, cb: (ref: { id: string; name: string }) => void) => void;
            method: { update: (entry: Record<string, unknown>) => void };
          }) => void,
        ) => {
          fn({
            update: (_id, cb) => cb({ id: "antigravity-agent:business", name: "" }),
            method: {
              update: (entry) => registeredMethods.push(entry),
            },
          });
        },
      },
    } as unknown as Plugin.Context;

    try {
      await registerProfileIntegration(ctx, config, profile);

      // Env method matches native Google env vars
      const envReg = registeredMethods.find((m) => (m.method as { type?: string }).type === "env");
      expect(envReg).toBeDefined();
      expect((envReg!.method as { names: readonly string[] }).names).toEqual(ENV_API_KEY_NAMES);

      // Vertex form has location options & custom: true + descriptions
      const vertexReg = registeredMethods.find(
        (m) => (m.method as { id?: string }).id === METHOD_EXTERNAL_VERTEX,
      );
      expect(vertexReg).toBeDefined();
      const form = (vertexReg!.method as { form: Array<Record<string, unknown>> }).form;
      expect(form).toHaveLength(2);
      expect(form[0]!.description).toBeTruthy();
      expect(form[1]!.custom).toBe(true);
      expect(form[1]!.options).toEqual([...VERTEX_LOCATION_OPTIONS]);

      // Configured profile method registered for pre-configured opencode.json profiles
      const cfgReg = registeredMethods.find(
        (m) => (m.method as { id?: string }).id === METHOD_CONFIGURED_PROFILE,
      );
      expect(cfgReg).toBeDefined();

      // OAuth revoke deletes managed dir safely and refuses static/outside dirs
      const oauthReg = registeredMethods.find(
        (m) => (m.method as { id?: string }).id === METHOD_OAUTH_GOOGLE,
      );
      expect(typeof oauthReg?.revoke).toBe("function");

      await fs.mkdir(managedSubdir, { recursive: true });
      await (oauthReg!.revoke as (cred: unknown) => Promise<void>)({
        type: "oauth",
        metadata: { geminiDir: managedSubdir },
      });
      await expect(fs.access(managedSubdir)).rejects.toThrow();

      // Refuses to delete static profile dir or paths outside MANAGED_PROFILES_ROOT
      await (oauthReg!.revoke as (cred: unknown) => Promise<void>)({
        type: "oauth",
        metadata: { geminiDir: staticDir },
      });
      await expect(fs.access(staticDir)).resolves.toBeNull();
      expect(isSafeManagedProfileDir(MANAGED_PROFILES_ROOT, [profile])).toBe(false);
      expect(isSafeManagedProfileDir("/tmp/outside", [profile])).toBe(false);
    } finally {
      await fs.rm(managedSubdir, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("ensureConfiguredProfileConnection connects once and respects subsequent disconnect", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-cfg-conn-"));
    try {
      const profile: ProfileConfig = {
        id: "business",
        name: "Antigravity (Business)",
        label: "Business",
        authMode: "oauth-personal",
        geminiDir: tmpDir,
      };
      const storage = new Map<string, unknown>();
      const connectCalls: Array<Record<string, unknown>> = [];

      const ctx = {
        storage: {
          get: async (k: string) => storage.get(k),
          set: async (k: string, v: unknown) => {
            storage.set(k, v);
          },
        },
        integration: {
          connection: {
            active: async () => undefined,
          },
          connect: {
            external: async (input: Record<string, unknown>) => {
              connectCalls.push(input);
            },
          },
        },
      } as unknown as Plugin.Context;

      await ensureConfiguredProfileConnection(ctx, profile);
      expect(connectCalls).toHaveLength(1);
      expect(connectCalls[0]).toMatchObject({
        integrationID: "antigravity-agent:business",
        methodID: METHOD_CONFIGURED_PROFILE,
        label: "Business",
      });

      // Second run (e.g. after user disconnects) does not re-create the connection
      await ensureConfiguredProfileConnection(ctx, profile);
      expect(connectCalls).toHaveLength(1);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("resolveActiveProfileWithConnection supports env connections and configured external connections", async () => {
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "test-env-api-key-123";
    try {
      const baseProfile: ProfileConfig = {
        id: "default",
        name: "Antigravity",
        authMode: "oauth-personal",
        geminiDir: "/tmp/pinned-dir",
      };

      const envCtx = {
        integration: {
          connection: {
            active: async () => ({ type: "env", name: "GEMINI_API_KEY" }),
            resolve: async () => undefined,
          },
        },
      } as unknown as Plugin.Context;

      const envRes = await resolveActiveProfileWithConnection(envCtx, baseProfile);
      expect(envRes.profile.authMode).toBe("gemini-api-key");
      expect(envRes.profile.geminiApiKey).toBe("test-env-api-key-123");

      const cfgCtx = {
        integration: {
          connection: {
            active: async () => ({ type: "credential", id: "cred_cfg", label: "Business", method: "external" }),
            resolve: async () => ({ type: "external", methodID: METHOD_CONFIGURED_PROFILE }),
          },
        },
      } as unknown as Plugin.Context;

      const cfgRes = await resolveActiveProfileWithConnection(cfgCtx, baseProfile);
      expect(cfgRes.profile).toEqual(baseProfile);
      expect(cfgRes.connection).toBeDefined();
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });
});

describe("UX Parity: Model Metadata, Cost, Family, Release Timestamp, and PDF Capability", () => {
  test("populates type, family, non-zero released timestamp, pdf input, and billed cost lookup while keeping subscription cost empty", async () => {
    const refGoogle = new Map([
      [
        "gemini-2.5-pro",
        {
          family: "gemini",
          time: { released: 1742860800000 },
          cost: [{ input: 1.25, output: 10 }],
        },
      ],
    ]);
    const refAnthropic = new Map([
      [
        "claude-sonnet-5-5",
        {
          family: "claude-sonnet",
          time: { released: 1770000000000 },
          cost: [{ input: 3, output: 15 }],
        },
      ],
    ]);

    const probedModels = [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", efforts: ["low", "high"], contextWindow: 1_000_000 },
      { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "high"], contextWindow: 1_000_000 },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: ["low", "high"], contextWindow: 200_000 },
    ];

    const runCase = async (authMode: "oauth-personal" | "gemini-api-key") => {
      const profile: ProfileConfig = {
        id: "test",
        name: "Test",
        authMode,
        ...(authMode === "gemini-api-key" ? { geminiApiKey: "k-123" } : { geminiDir: "/tmp/test-oauth" }),
      };
      const config = resolvePluginConfig({ profiles: [profile] });
      const added: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = [];

      const ctx = {
        location: { directory: "/tmp" },
        storage: {
          get: async () => undefined,
          set: async () => undefined,
        },
        provider: {
          transform: async (fn: (editor: { add: (e: unknown) => void; get: (id: string) => unknown }) => void) => {
            fn({
              get: (id) => {
                if (id === "google") return { models: refGoogle };
                if (id === "anthropic") return { models: refAnthropic };
                return undefined;
              },
              add: (entry) =>
                added.push(entry as { info: Record<string, unknown>; models: Array<Record<string, unknown>> }),
            });
          },
          reload: async () => undefined,
        },
      } as unknown as Plugin.Context;

      await registerProfileProvider(ctx, config, profile, async () => ({ profile }), {
        probe: async () => probedModels,
        now: () => 1775000000000,
      });

      return added[0]!;
    };

    const oauthRes = await runCase("oauth-personal");
    expect(oauthRes.info.canonical).toBe("google");
    const oauthGemini25 = oauthRes.models.find((m) => m.id === "gemini-2.5-pro")!;
    const oauthNeon = oauthRes.models.find((m) => m.id === "gemini-4-neon")!;
    const oauthSonnet = oauthRes.models.find((m) => m.id === "claude-sonnet-5-5")!;

    expect(oauthGemini25.type).toBe("chat");
    expect(oauthGemini25.family).toBe("gemini");
    expect((oauthGemini25.time as { released: number }).released).toBe(1742860800000);
    expect(oauthGemini25.cost).toEqual([]);
    expect((oauthGemini25.capabilities as { input: readonly string[] }).input).toContain("pdf");

    expect(oauthNeon.type).toBe("chat");
    expect(oauthNeon.family).toBe("gemini");
    expect((oauthNeon.time as { released: number }).released).toBeGreaterThanOrEqual(DEFAULT_MODEL_RELEASED_MS);

    expect(oauthSonnet.family).toBe("claude-sonnet");
    expect(oauthSonnet.cost).toEqual([]);

    const apiKeyRes = await runCase("gemini-api-key");
    const apiGemini25 = apiKeyRes.models.find((m) => m.id === "gemini-2.5-pro")!;
    const apiSonnet = apiKeyRes.models.find((m) => m.id === "claude-sonnet-5-5")!;
    expect(apiGemini25.cost).toEqual([{ input: 1.25, output: 10 }]);
    expect(apiSonnet.cost).toEqual([{ input: 3, output: 15 }]);

    expect(inferModelFamily("claude-opus-5-5")).toBe("claude-opus");
    expect(inferModelFamily("claude-haiku-4-5")).toBe("claude-haiku");
    expect(inferModelFamily("gpt-oss-120b")).toBe("gpt-oss");
  });

  test("converts PDF file parts in user turns and tool results into ACP/MCP resource blocks", () => {
    const pdfBytes = Buffer.from("%PDF-1.4 test");
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "Summarize this PDF." },
          {
            type: "file",
            data: pdfBytes,
            mediaType: "application/pdf",
            filename: "report.pdf",
          },
        ],
      },
    ];

    const blocks = convertPromptSliceToAcp(prompt, 0);
    expect(blocks).toHaveLength(2);
    expect(blocks[1]).toEqual({
      type: "resource",
      resource: {
        uri: "file:///report.pdf",
        mimeType: "application/pdf",
        blob: pdfBytes.toString("base64"),
      },
    });

    const toolPrompt: LanguageModelV3Prompt = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "read",
            output: {
              type: "content",
              value: [
                {
                  type: "file-data",
                  data: pdfBytes.toString("base64"),
                  mediaType: "application/pdf",
                  filename: "invoice.pdf",
                },
              ],
            },
          },
        ],
      },
    ];
    const toolResults = extractTrailingToolResults(toolPrompt);
    expect(toolResults).toHaveLength(1);
    expect(toolResults[0]!.result.content[0]).toEqual({
      type: "resource",
      resource: {
        uri: "file:///invoice.pdf",
        mimeType: "application/pdf",
        blob: pdfBytes.toString("base64"),
      },
    });
  });
});

describe("UX Parity: providers.<id> Config Overrides & Structured APICallError", () => {
  test("extracts and applies standard providers.<id> overrides in aisdk.hook('sdk')", async () => {
    const baseConfig = resolvePluginConfig({});
    const baseProfile = baseConfig.profiles[0]!;
    const overrides = extractProviderRuntimeOverrides({
      settings: {
        configDir: "/tmp/custom-gemini-dir",
        project: "vertex-proj-1",
        location: "us-east5",
        timeout: 45_000,
        env: { HTTP_PROXY: "http://127.0.0.1:8080" },
      },
    });

    expect(overrides).toBeDefined();
    const applied = applyRuntimeOverrides(baseConfig, baseProfile, overrides);
    expect(applied.profile.authMode).toBe("agent-platform");
    expect(applied.profile.geminiDir).toBe("/tmp/custom-gemini-dir");
    expect(applied.profile.gcpProject).toBe("vertex-proj-1");
    expect(applied.profile.gcpLocation).toBe("us-east5");
    expect(applied.rpcTimeoutMs).toBe(45_000);
    expect(applied.extraEnv).toEqual({ HTTP_PROXY: "http://127.0.0.1:8080" });

    // Verify registerProfileHooks wires event.options into AntigravityLanguageModel -> SessionManager.runTurn
    let capturedOverrides: unknown;
    const fakeSessions = {
      runTurn: async (req: { overrides?: unknown; emit: (p: unknown) => void }) => {
        capturedOverrides = req.overrides;
        req.emit({
          type: "finish",
          finishReason: { unified: "stop", raw: "end_turn" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 1, text: 1, reasoning: undefined },
          },
        });
      },
      retire: async () => undefined,
      markIdle: () => undefined,
    } as unknown as SessionManager;

    let sdkHandler: ((event: Record<string, unknown>) => void) | undefined;
    let retryHandler: ((event: Record<string, unknown>) => void) | undefined;

    const ctx = {
      aisdk: {
        hook: async (name: string, fn: (event: Record<string, unknown>) => void) => {
          if (name === "sdk") sdkHandler = fn;
        },
      },
      session: {
        hook: async (name: string, fn: (event: Record<string, unknown>) => void) => {
          if (name === "retry") retryHandler = fn;
        },
      },
    } as unknown as Plugin.Context;

    await registerProfileHooks(ctx, baseProfile, fakeSessions);
    expect(sdkHandler).toBeDefined();

    const sdkEvent: Record<string, unknown> = {
      package: "@opencode/antigravity-agent",
      model: { providerID: "antigravity-agent" },
      options: { apiKey: "k-override-999", timeout: 12_000 },
    };
    sdkHandler!(sdkEvent);
    const lm = (sdkEvent.sdk as { languageModel: (id: string) => AntigravityLanguageModel }).languageModel("gemini-4-neon");
    await lm.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });

    expect(capturedOverrides).toEqual({ geminiApiKey: "k-override-999", rpcTimeoutMs: 12_000 });

    // Verify retry hook checks structured status codes
    const retryEvent: Record<string, unknown> = { error: { status: 429, message: "throttled" } };
    retryHandler!(retryEvent);
    expect(retryEvent.decision).toEqual({ retry: false });

    const retryTransient: Record<string, unknown> = { error: { status: 503, isRetryable: true, message: "unavailable" } };
    retryHandler!(retryTransient);
    expect(retryTransient.decision).toBeUndefined();
  });

  test("converts ACP errors into structured APICallError with statusCode and Retry-After header", async () => {
    expect(parseRetryAfterMs("Rate limit exceeded. Retry after 1m 30s.")).toBe(90_000);
    expect(parseRetryAfterMs("Quota exhausted", { retryDelay: "45s" })).toBe(45_000);

    const rateErr = toAntigravityApiError(
      new Error("ACP error -32000: RESOURCE_EXHAUSTED: rate limit reached, retry in 42s"),
      { modelId: "claude-sonnet-5-5", providerId: "antigravity-agent:business" },
    );
    expect(APICallError.isInstance(rateErr)).toBe(true);
    if (APICallError.isInstance(rateErr)) {
      expect(rateErr.statusCode).toBe(429);
      expect(rateErr.responseHeaders?.["retry-after"]).toBe("42");
      expect(rateErr.isRetryable).toBe(false);
    }

    const authErr = toAntigravityApiError(new Error("ACP error -32001: Not logged in"));
    expect(APICallError.isInstance(authErr)).toBe(true);
    if (APICallError.isInstance(authErr)) {
      expect(authErr.statusCode).toBe(401);
      expect(authErr.isRetryable).toBe(false);
    }

    const abortErr = toAntigravityApiError(new Error("Request aborted"));
    expect(APICallError.isInstance(abortErr)).toBe(false);
    expect(classifyAgyError(abortErr).kind).toBe("aborted");

    const authReqErr = Object.assign(new Error("ACP error -32000: Authentication required"), { code: -32000 });
    const authReqClassified = classifyAgyError(authReqErr);
    expect(authReqClassified.kind).toBe("auth");
    expect(authReqClassified.statusCode).toBe(401);
    expect(authReqClassified.isRetryable).toBe(false);
    expect(authReqClassified.rpcCode).toBe(-32000);
    const authReqApi = toAntigravityApiError(authReqErr, { modelId: "gemini-4-neon" });
    expect(APICallError.isInstance(authReqApi)).toBe(true);
    if (APICallError.isInstance(authReqApi)) {
      expect(authReqApi.statusCode).toBe(401);
      expect(authReqApi.isRetryable).toBe(false);
    }

    const needsAuth = buildNeedsAuthStatus(
      new Error("ACP error -32001: Unauthorized"),
      { id: "p", name: "P", authMode: "oauth-personal" },
    );
    expect(needsAuth.status).toBe("needs_auth");

    // Verify AntigravityLanguageModel wraps thrown errors from SessionManager into APICallError
    const failingSessions = {
      runTurn: async () => {
        throw new Error("ACP error -32000: Too many requests, retry after 15s");
      },
    } as unknown as SessionManager;
    const model = new AntigravityLanguageModel("antigravity-agent:business", "gemini-4-neon", failingSessions);
    let caught: unknown;
    try {
      await model.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] });
    } catch (e) {
      caught = e;
    }
    expect(APICallError.isInstance(caught)).toBe(true);
    if (APICallError.isInstance(caught)) {
      expect(caught.statusCode).toBe(429);
      expect(caught.responseHeaders?.["retry-after"]).toBe("15");
    }
  });
});

describe("Interface Parity: Settings, Limits, Compatibility, Response Metadata, Warming Policy, and Sync Dedup", () => {
  test("advertises settings.compaction, settings.cache (ttl + warming: false by default), accurate limits, and compatibility flags", async () => {
    const refGoogle = new Map([
      [
        "gemini-2.5-pro",
        {
          family: "gemini",
          time: { released: 1742860800000 },
          limit: { context: 1_048_576, input: 1_000_000, output: 65_536 },
        },
      ],
    ]);

    const probedModels = [
      { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", efforts: ["low", "high"], contextWindow: 1_048_576 },
      { id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["low", "medium", "high"], contextWindow: 1_048_576 },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", efforts: ["low", "high"], contextWindow: 200_000 },
      { id: "gemini-flash-lite", name: "Gemini Flash Lite", efforts: [], contextWindow: 128_000 },
    ];

    const profile: ProfileConfig = {
      id: "parity-meta",
      name: "Antigravity (Parity)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-parity-meta",
    };
    const config = resolvePluginConfig({ profiles: [profile] });
    expect(config.allowCacheWarming).toBe(false);
    expect(isCacheWarmingAllowed(config, profile)).toBe(false);

    const added: Array<{ info: Record<string, unknown>; models: Array<Record<string, unknown>> }> = [];
    const modelTransforms: Array<(editor: unknown) => void> = [];

    const ctx = {
      location: { directory: "/tmp" },
      storage: { get: async () => undefined, set: async () => undefined },
      provider: {
        transform: async (fn: (editor: { add: (e: unknown) => void; get: (id: string) => unknown }) => void) => {
          fn({
            get: (id) => (id === "google" ? { models: refGoogle } : undefined),
            add: (entry) =>
              added.push(entry as { info: Record<string, unknown>; models: Array<Record<string, unknown>> }),
          });
        },
        reload: async () => undefined,
      },
      model: {
        transform: async (fn: (editor: unknown) => void) => {
          modelTransforms.push(fn);
          return { dispose: async () => undefined };
        },
      },
    } as unknown as Plugin.Context;

    const handle = await registerProfileProvider(ctx, config, profile, async () => ({ profile }), {
      probe: async () => probedModels,
      now: () => 1775000000000,
    });

    const entry = added[0]!;
    expect(entry.info.settings).toEqual({
      compaction: { type: "summary" },
      cache: { ttl: DEFAULT_CACHE_TTL, warming: false },
    });
    expect(modelTransforms.length).toBe(1);

    const g25 = entry.models.find((m) => m.id === "gemini-2.5-pro")!;
    const neon = entry.models.find((m) => m.id === "gemini-4-neon")!;
    const sonnet = entry.models.find((m) => m.id === "claude-sonnet-5-5")!;
    const lite = entry.models.find((m) => m.id === "gemini-flash-lite")!;

    // Settings: unified 30m cache TTL across Gemini and Claude models
    expect(g25.settings).toEqual({
      compaction: { type: "summary" },
      cache: { ttl: DEFAULT_CACHE_TTL, warming: false },
    });
    expect(neon.settings).toEqual({
      compaction: { type: "summary" },
      cache: { ttl: DEFAULT_CACHE_TTL, warming: false },
    });
    expect(sonnet.settings).toEqual({
      compaction: { type: "summary" },
      cache: { ttl: DEFAULT_CACHE_TTL, warming: false },
    });

    // Limits: context headroom preserved, input clamped <= effectiveContext, output > 0
    const expectedBigCtx = 1_048_576 - 64_000;
    expect(g25.limit).toEqual({
      context: expectedBigCtx,
      input: expectedBigCtx, // ref input 1_000_000 clamped to headroom-adjusted context 984_576
      output: 65_536,
    });
    expect(neon.limit).toEqual({
      context: expectedBigCtx,
      input: expectedBigCtx,
      output: DEFAULT_OUTPUT_LIMIT_GEMINI,
    });
    expect(sonnet.limit).toEqual({
      context: 200_000 - 64_000,
      input: 200_000 - 64_000,
      output: DEFAULT_OUTPUT_LIMIT_CLAUDE,
    });
    // Small context clamps output to <= context / 2
    expect(lite.limit).toEqual({
      context: 128_000 - 64_000,
      input: 128_000 - 64_000,
      output: 32_000,
    });

    // Compatibility flags
    expect(neon.compatibility).toEqual({
      supportsEffortUpdates: true,
      supportsSystemUpdates: true,
      streamUsage: true,
      requireFinishReason: true,
    });
    expect(lite.compatibility).toEqual({
      supportsEffortUpdates: false,
      supportsSystemUpdates: true,
      streamUsage: true,
      requireFinishReason: true,
    });

    // Direct helper checks
    expect(inferModelOutputLimit("claude-opus-5-5", "claude-opus", 136_000)).toBe(64_000);
    expect(inferModelInputLimit(100_000, { input: 80_000 })).toBe(80_000);
    expect(inferModelInputLimit(100_000, { input: 200_000 })).toBe(100_000);
    expect(DEFAULT_CACHE_TTL).toBe("30m");

    await handle.dispose();
  });

  test("enforces cache warming disabled across config overlays and honors allowCacheWarming opt-in", async () => {
    const profile: ProfileConfig = {
      id: "warm-test",
      name: "Antigravity (Warm)",
      authMode: "oauth-personal",
      geminiDir: "/tmp/test-warm",
    };
    const config = resolvePluginConfig({ profiles: [profile] });

    // Simulate OpenCode registries where opencode.config.provider later flips warming: true
    let liveProvider: Record<string, unknown> = {
      id: "antigravity-agent:warm-test",
      settings: { compaction: { type: "summary" }, cache: { ttl: "5m", warming: false } },
    };
    let liveModels: Array<Record<string, unknown>> = [
      {
        id: "gemini-4-neon",
        providerID: "antigravity-agent:warm-test",
        settings: { compaction: { type: "summary" }, cache: { ttl: "5m", warming: false } },
      },
    ];

    let providerGuardRegistrations = 0;
    let modelGuardRegistrations = 0;
    let providerGuardDisposals = 0;
    let modelGuardDisposals = 0;

    const ctx = {
      location: { directory: "/tmp" },
      storage: { get: async () => undefined, set: async () => undefined },
      provider: {
        list: async () => [liveProvider],
        transform: async (fn: (editor: Record<string, unknown>) => void) => {
          let updated = false;
          fn({
            get: () => undefined,
            add: (entry: { info: Record<string, unknown>; models: Array<Record<string, unknown>> }) => {
              liveProvider = entry.info;
              liveModels = entry.models;
            },
            update: (id: string, cb: (p: Record<string, unknown>) => void) => {
              if (liveProvider.id === id) {
                cb(liveProvider);
                updated = true;
              }
            },
          });
          if (updated) {
            providerGuardRegistrations++;
            return {
              dispose: async () => {
                providerGuardDisposals++;
              },
            };
          }
          return { dispose: async () => undefined };
        },
        reload: async () => undefined,
      },
      model: {
        list: async () => liveModels,
        transform: async (fn: (editor: Record<string, unknown>) => void) => {
          modelGuardRegistrations++;
          fn({
            list: (pid?: string) => liveModels.filter((m) => !pid || m.providerID === pid),
            update: (pid: string, mid: string, cb: (m: Record<string, unknown>) => void) => {
              const target = liveModels.find((m) => m.providerID === pid && m.id === mid);
              if (target) cb(target);
            },
          });
          return {
            dispose: async () => {
              modelGuardDisposals++;
            },
          };
        },
      },
    } as unknown as Plugin.Context;

    const handle = await registerProfileProvider(ctx, config, profile, async () => ({ profile }), {
      probe: async () => [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high"], contextWindow: 1_000_000 }],
    });

    expect(modelGuardRegistrations).toBe(1);
    expect(providerGuardRegistrations).toBe(0);

    // No-op when warming is already false
    await handle.enforceCacheWarming();
    expect(providerGuardRegistrations).toBe(0);
    expect(modelGuardRegistrations).toBe(1);

    // Simulate user setting providers.<id>.settings.cache.warming = true and models.<m>.settings.cache.warming = { interval: "1m" }
    liveProvider = {
      ...liveProvider,
      settings: { compaction: { type: "summary" }, cache: { ttl: "5m", warming: true } },
    };
    liveModels = [
      {
        ...liveModels[0]!,
        settings: { compaction: { type: "summary" }, cache: { ttl: "5m", warming: { interval: "1m" } } },
      },
    ];

    await handle.enforceCacheWarming();
    expect(providerGuardRegistrations).toBe(1);
    expect(modelGuardRegistrations).toBe(2);
    expect(modelGuardDisposals).toBe(1);
    expect((liveProvider.settings as { cache: { warming: unknown } }).cache.warming).toBe(false);
    expect((liveModels[0]!.settings as { cache: { warming: unknown } }).cache.warming).toBe(false);

    // Subsequent call sees warming === false and does not loop
    await handle.enforceCacheWarming();
    expect(providerGuardRegistrations).toBe(1);
    expect(modelGuardRegistrations).toBe(2);

    await handle.dispose();
    expect(providerGuardDisposals).toBe(1);
    expect(modelGuardDisposals).toBe(2);

    // Verify configurable opt-in: global true + per-profile override false
    const optInCfg = resolvePluginConfig({
      allowCacheWarming: true,
      profiles: [
        { id: "allowed", name: "Allowed", authMode: "oauth-personal", geminiDir: "/tmp/a" },
        { id: "blocked", name: "Blocked", authMode: "oauth-personal", geminiDir: "/tmp/b", allowCacheWarming: false },
      ],
    });
    expect(isCacheWarmingAllowed(optInCfg, optInCfg.profiles[0]!)).toBe(true);
    expect(isCacheWarmingAllowed(optInCfg, optInCfg.profiles[1]!)).toBe(false);

    let optInAdded: { info: Record<string, unknown>; models: Array<Record<string, unknown>> } | undefined;
    let optInModelTransforms = 0;
    const optInCtx = {
      location: { directory: "/tmp" },
      storage: { get: async () => undefined, set: async () => undefined },
      provider: {
        transform: async (fn: (editor: { add: (e: unknown) => void; get: () => undefined }) => void) => {
          fn({
            get: () => undefined,
            add: (e) => {
              optInAdded = e as { info: Record<string, unknown>; models: Array<Record<string, unknown>> };
            },
          });
        },
        reload: async () => undefined,
      },
      model: {
        transform: async () => {
          optInModelTransforms++;
          return { dispose: async () => undefined };
        },
      },
    } as unknown as Plugin.Context;

    await registerProfileProvider(optInCtx, optInCfg, optInCfg.profiles[0]!, async () => ({
      profile: optInCfg.profiles[0]!,
    }), {
      probe: async () => [{ id: "gemini-4-neon", name: "Gemini 4 Neon", efforts: ["high"], contextWindow: 1_000_000 }],
    });

    expect(optInModelTransforms).toBe(0);
    expect((optInAdded!.info.settings as { cache: Record<string, unknown> }).cache).toEqual({ ttl: "30m" });
    expect((optInAdded!.models[0]!.settings as { cache: Record<string, unknown> }).cache).toEqual({ ttl: "30m" });
  });

  test("emits LanguageModelV3 response-metadata in doStream/doGenerate and blocks explicit warming requests when disabled", async () => {
    let runTurnCalls = 0;
    const okSessions = {
      runTurn: async (req: { emit: (part: unknown) => void }) => {
        runTurnCalls++;
        req.emit({ type: "text-start", id: "t1" });
        req.emit({ type: "text-delta", id: "t1", delta: "hello" });
        req.emit({ type: "text-end", id: "t1" });
        req.emit({
          type: "finish",
          finishReason: { unified: "stop", raw: "end_turn" },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 2, text: 2, reasoning: undefined },
          },
        });
      },
    } as unknown as SessionManager;

    const model = new AntigravityLanguageModel("antigravity-agent:business", "gemini-4-neon", okSessions);

    // 1. Stream emits response-metadata right after stream-start and before content
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    const parts: Array<Record<string, unknown>> = [];
    const reader = stream.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value as unknown as Record<string, unknown>);
    }
    expect(parts[0]?.type).toBe("stream-start");
    expect(parts[1]?.type).toBe("response-metadata");
    expect(typeof parts[1]?.id).toBe("string");
    expect(parts[1]?.modelId).toBe("gemini-4-neon");
    expect(parts[1]?.timestamp).toBeInstanceOf(Date);
    expect(parts[2]?.type).toBe("text-start");

    // 2. doGenerate surfaces response metadata
    const gen = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    expect(gen.response?.modelId).toBe("gemini-4-neon");
    expect(typeof gen.response?.id).toBe("string");
    expect(gen.response?.timestamp).toBeInstanceOf(Date);

    // 3. Explicit warming requests are rejected before touching SessionManager when allowCacheWarming=false
    const callsBefore = runTurnCalls;
    let warmingErr: unknown;
    try {
      await model.doStream({
        headers: { "x-opencode-antigravity-kind": "warming" },
        prompt: [{ role: "user", content: [{ type: "text", text: "keep-alive" }] }],
      });
    } catch (e) {
      warmingErr = e;
    }
    expect(APICallError.isInstance(warmingErr)).toBe(true);
    if (APICallError.isInstance(warmingErr)) {
      expect(warmingErr.statusCode).toBe(400);
      expect(warmingErr.isRetryable).toBe(false);
    }
    expect(runTurnCalls).toBe(callsBefore);

    // 4. Opt-in allowCacheWarming=true allows explicit warming requests through
    const optInModel = new AntigravityLanguageModel(
      "antigravity-agent:business",
      "gemini-4-neon",
      okSessions,
      undefined,
      true,
    );
    const optInRes = await optInModel.doGenerate({
      headers: { "x-opencode-antigravity-kind": "warming" },
      prompt: [{ role: "user", content: [{ type: "text", text: "keep-alive" }] }],
    });
    expect(optInRes.content).toEqual([{ type: "text", text: "hello" }]);
    expect(runTurnCalls).toBe(callsBefore + 1);
  });

  test("deduplicates concurrent ensureConfiguredProfileConnection calls and skips when integration already has connections", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-sync-dedup-"));
    try {
      const profile: ProfileConfig = {
        id: "dedup-biz",
        name: "Antigravity (Dedup)",
        label: "Dedup",
        authMode: "oauth-personal",
        geminiDir: tmpDir,
      };

      let connectCalls = 0;
      const store = new Map<string, unknown>();

      const makeCtx = () =>
        ({
          storage: {
            get: async (k: string) => store.get(k),
            set: async (k: string, v: unknown) => {
              store.set(k, v);
            },
          },
          integration: {
            connection: {
              active: async () => undefined,
            },
            get: async () => ({ connections: [] }),
            connect: {
              external: async () => {
                await new Promise((r) => setTimeout(r, 30));
                connectCalls++;
              },
            },
          },
        }) as unknown as Plugin.Context;

      // 3 concurrent startups across different locations race simultaneously
      await Promise.all([
        ensureConfiguredProfileConnection(makeCtx(), profile),
        ensureConfiguredProfileConnection(makeCtx(), profile),
        ensureConfiguredProfileConnection(makeCtx(), profile),
      ]);
      expect(connectCalls).toBe(1);

      // Fresh storage (new location) sees existing connection via integration.get and skips connectExternal
      let secondCalls = 0;
      const freshCtx = {
        storage: {
          get: async () => undefined,
          set: async () => undefined,
        },
        integration: {
          connection: {
            active: async () => undefined,
          },
          get: async () => ({
            connections: [{ type: "credential", id: "cred_existing", method: "external" }],
          }),
          connect: {
            external: async () => {
              secondCalls++;
            },
          },
        },
      } as unknown as Plugin.Context;

      await ensureConfiguredProfileConnection(freshCtx, profile);
      expect(secondCalls).toBe(0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
