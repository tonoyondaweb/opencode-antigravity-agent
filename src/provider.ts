import type { ConnectionInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { probeProfile, type ProbedModel } from "./acp/probe.js";
import {
  type AuthMode,
  hasExplicitProfileConfig,
  isCacheWarmingAllowed,
  type PluginConfig,
  type ProfileConfig,
  profileProviderId,
  PROVIDER_PACKAGE,
} from "./config.js";
import {
  type ActiveProfileResolution,
  buildNeedsAuthStatus,
  reportConnectionStatus,
} from "./integration.js";

type PluginContext = Plugin.Context;

export const DEFAULT_CATALOG_REFRESH_TTL_MS = 60 * 60_000;
/**
 * Baseline release timestamp (2026-01-01 UTC) used when a newly released Antigravity model
 * is not yet listed in models.dev, preventing `released: 0` (1970) from sorting it to the bottom.
 */
export const DEFAULT_MODEL_RELEASED_MS = Date.UTC(2026, 0, 1);
/**
 * KV prompt-cache TTL advertised on Antigravity providers and models.
 * Aligned with the 30m local session idle timeout (`idleTimeoutMs`) and empirical Antigravity
 * warm-cache measurements past 30m (idle compaction at 0.85x fires at 25m 30s on a live session).
 */
export const DEFAULT_CACHE_TTL = "30m" as const;
/** Standard per-turn output token limits when a model is not yet listed in canonical models.dev catalogs. */
export const DEFAULT_OUTPUT_LIMIT_CLAUDE = 64_000;
export const DEFAULT_OUTPUT_LIMIT_GEMINI = 65_536;
export const DEFAULT_OUTPUT_LIMIT_FALLBACK = 65_536;

export interface RegisterProfileProviderOptions {
  /** Minimum age (ms) of a warm cached model catalog before triggering a background refresh probe. */
  readonly catalogRefreshTtlMs?: number;
  /** Optional probe override for testing. */
  readonly probe?: (
    config: PluginConfig,
    profile: ProfileConfig,
    cwd: string,
  ) => Promise<readonly ProbedModel[]>;
  /** Optional clock override for testing. */
  readonly now?: () => number;
}

interface StoredCatalog {
  readonly models: readonly ProbedModel[];
  readonly updatedAt?: number;
}

type ProbeOutcome =
  | { readonly ok: true; readonly models: readonly ProbedModel[] }
  | { readonly ok: false; readonly error: unknown };

interface ReferenceModelLimit {
  readonly context?: number;
  readonly input?: number;
  readonly output?: number;
}

interface ReferenceModelInfo {
  readonly family?: string;
  readonly time?: { readonly released?: number };
  readonly cost?: readonly unknown[];
  readonly limit?: ReferenceModelLimit;
}

interface DisposableRegistration {
  readonly dispose?: () => Promise<void> | void;
}

const inFlightProbes = new Map<string, Promise<ProbeOutcome>>();

const REFERENCE_PROVIDER_IDS = ["google", "google-vertex", "anthropic", "openai"] as const;

function connectionIdOf(connection?: ConnectionInfo): string | undefined {
  if (!connection) return undefined;
  if ("id" in connection && typeof connection.id === "string") return connection.id;
  if ("type" in connection && connection.type === "env" && "name" in connection && typeof connection.name === "string") {
    return `env:${connection.name}`;
  }
  return undefined;
}

function catalogStorageKey(profile: ProfileConfig, connectionId?: string): string {
  const parts = [
    profile.id,
    profile.authMode,
    profile.geminiDir ?? "",
    profile.appDataDir ?? "",
    profile.gcpProject ?? "",
    profile.gcpLocation ?? "",
    connectionId ?? "",
  ];
  return `catalog:${parts.join(":")}`;
}

function toJsonCatalog(models: readonly ProbedModel[], updatedAt: number) {
  return {
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      efforts: [...m.efforts],
      contextWindow: m.contextWindow,
    })),
    updatedAt,
  };
}

/**
 * Derives a consistent OpenCode model `family` identifier when a model is not yet listed
 * in canonical models.dev catalogs.
 */
export function inferModelFamily(modelId: string): string | undefined {
  const id = modelId.toLowerCase().replace(/^models\//, "").replace(/^anthropic\./, "");
  if (id.startsWith("claude-opus")) return "claude-opus";
  if (id.startsWith("claude-sonnet")) return "claude-sonnet";
  if (id.startsWith("claude-haiku")) return "claude-haiku";
  if (id.startsWith("claude")) return "claude";
  if (id.startsWith("gemini")) return "gemini";
  if (id.startsWith("gpt-oss")) return "gpt-oss";
  if (id.startsWith("gpt-")) return "gpt";
  return undefined;
}

function lookupReferenceModel(
  modelId: string,
  refMaps: readonly ReadonlyMap<string, ReferenceModelInfo>[],
): ReferenceModelInfo | undefined {
  if (refMaps.length === 0) return undefined;
  const cleaned = modelId.replace(/^models\//, "").replace(/^anthropic\./, "");
  const dotVersion = cleaned.replace(/(\d+)-(\d+)$/, "$1.$2");
  const dashVersion = cleaned.replace(/(\d+)\.(\d+)$/, "$1-$2");
  const candidates = new Set<string>([
    modelId,
    cleaned,
    `${cleaned}@default`,
    dotVersion,
    dashVersion,
  ]);
  for (const map of refMaps) {
    for (const candidate of candidates) {
      const hit = map.get(candidate);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * Derives a realistic output token limit from canonical models.dev metadata or model family
 * defaults so OpenCode's compaction budget and output clamping never see `limit.output = 0`.
 */
export function inferModelOutputLimit(
  modelId: string,
  family: string | undefined,
  effectiveContext: number,
  refLimit?: ReferenceModelLimit,
): number {
  const maxSafeOutput = Math.max(4_096, Math.floor(effectiveContext / 2));
  if (typeof refLimit?.output === "number" && Number.isFinite(refLimit.output) && refLimit.output > 0) {
    return Math.min(Math.floor(refLimit.output), maxSafeOutput);
  }
  const fam = family ?? inferModelFamily(modelId);
  if (fam?.startsWith("claude")) {
    return Math.min(DEFAULT_OUTPUT_LIMIT_CLAUDE, maxSafeOutput);
  }
  if (fam === "gemini") {
    return Math.min(DEFAULT_OUTPUT_LIMIT_GEMINI, maxSafeOutput);
  }
  return Math.min(DEFAULT_OUTPUT_LIMIT_FALLBACK, maxSafeOutput);
}

/**
 * Derives `limit.input` from canonical models.dev metadata while never exceeding the
 * headroom-adjusted `effectiveContext` ceiling.
 */
export function inferModelInputLimit(
  effectiveContext: number,
  refLimit?: ReferenceModelLimit,
): number {
  if (typeof refLimit?.input === "number" && Number.isFinite(refLimit.input) && refLimit.input > 0) {
    return Math.min(Math.floor(refLimit.input), effectiveContext);
  }
  return effectiveContext;
}

function buildCacheSettings(allowCacheWarming: boolean) {
  return {
    ttl: DEFAULT_CACHE_TTL,
    ...(allowCacheWarming ? {} : { warming: false as const }),
  };
}

function forceWarmingDisabledOnTarget(target: { settings?: unknown }): void {
  const existingSettings =
    target.settings && typeof target.settings === "object" && !Array.isArray(target.settings)
      ? (target.settings as Record<string, unknown>)
      : {};
  const existingCache =
    existingSettings.cache && typeof existingSettings.cache === "object" && !Array.isArray(existingSettings.cache)
      ? (existingSettings.cache as Record<string, unknown>)
      : {};
  target.settings = {
    ...existingSettings,
    cache: {
      ...existingCache,
      warming: false,
    },
  };
}

function toOpenCodeModel(
  providerID: string,
  model: ProbedModel,
  compactionHeadroomTokens: number,
  authMode: AuthMode,
  allowCacheWarming: boolean,
  refMaps: readonly ReadonlyMap<string, ReferenceModelInfo>[],
  fallbackReleasedAt: number,
) {
  // Advertise slightly below Antigravity's internal ceiling so OpenCode's compaction
  // always fires first and Antigravity's native auto-compaction never preempts it.
  const effectiveContext = Math.max(32_000, model.contextWindow - compactionHeadroomTokens);
  const ref = lookupReferenceModel(model.id, refMaps);
  const family = ref?.family ?? inferModelFamily(model.id);
  const effectiveOutput = inferModelOutputLimit(model.id, family, effectiveContext, ref?.limit);
  const effectiveInput = inferModelInputLimit(effectiveContext, ref?.limit);
  const released =
    typeof ref?.time?.released === "number" && ref.time.released > 0
      ? ref.time.released
      : Math.max(DEFAULT_MODEL_RELEASED_MS, fallbackReleasedAt);

  // Subscription OAuth accounts report empty cost (matches OpenCode's native claude-agent).
  // Billed Gemini API Key and Vertex AI accounts inherit canonical models.dev pricing when available.
  const cost =
    authMode === "oauth-personal"
      ? []
      : Array.isArray(ref?.cost)
        ? [...ref.cost]
        : [];

  return {
    id: model.id,
    modelID: model.id,
    providerID,
    type: "chat" as const,
    ...(family ? { family } : {}),
    name: model.name,
    settings: {
      compaction: { type: "summary" as const },
      cache: buildCacheSettings(allowCacheWarming),
    },
    compatibility: {
      supportsEffortUpdates: model.efforts.length > 0,
      supportsSystemUpdates: true,
      streamUsage: true,
      requireFinishReason: true,
    },
    limit: {
      context: effectiveContext,
      input: effectiveInput,
      output: effectiveOutput,
    },
    capabilities: {
      tools: true,
      input: ["text", "image", "audio", "pdf"] as const,
      output: ["text"] as const,
    },
    variants: model.efforts.map((effort) => ({
      id: effort,
      settings: { effort },
    })),
    time: { released },
    cost,
    status: "active" as const,
    enabled: true,
  };
}

async function probeWithTimeout(
  config: PluginConfig,
  profile: ProfileConfig,
  cwd: string,
  timeoutMs = 15_000,
): Promise<ProbeOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const models = await Promise.race([
      probeProfile(config, profile, cwd).then((p) => p.models),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out after ${timeoutMs}ms while probing Antigravity models.`)),
          timeoutMs,
        );
      }),
    ]);
    return { ok: true, models };
  } catch (error) {
    return { ok: false, error };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export interface ProfileProviderHandle {
  readonly refresh: () => Promise<void>;
  /**
   * Re-asserts `settings.cache.warming = false` on this profile's provider and models whenever
   * `allowCacheWarming` is `false` and an external overlay (such as `opencode.config.provider`)
   * attempted to enable cache warming. No-op when `allowCacheWarming` is `true` or already `false`.
   */
  readonly enforceCacheWarming: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

export async function registerProfileProvider(
  ctx: PluginContext,
  config: PluginConfig,
  baseProfile: ProfileConfig,
  resolveActive: () => Promise<ActiveProfileResolution> = async () => ({ profile: baseProfile }),
  options?: RegisterProfileProviderOptions,
): Promise<ProfileProviderHandle> {
  const providerID = profileProviderId(baseProfile);
  const allowCacheWarming = isCacheWarmingAllowed(config, baseProfile);
  const ttlMs = options?.catalogRefreshTtlMs ?? DEFAULT_CATALOG_REFRESH_TTL_MS;
  const now = options?.now ?? (() => Date.now());

  const runProbe = async (key: string, profile: ProfileConfig): Promise<ProbeOutcome> => {
    if (options?.probe) {
      try {
        const models = await options.probe(config, profile, ctx.location.directory);
        return { ok: true, models };
      } catch (error) {
        return { ok: false, error };
      }
    }
    const existing = inFlightProbes.get(key);
    if (existing) return existing;
    const p = probeWithTimeout(config, profile, ctx.location.directory).finally(() => {
      if (inFlightProbes.get(key) === p) {
        inFlightProbes.delete(key);
      }
    });
    inFlightProbes.set(key, p);
    return p;
  };

  let active = await resolveActive();
  const initialKey = catalogStorageKey(active.profile, connectionIdOf(active.connection));
  const saved = (await ctx.storage.get(initialKey)) as StoredCatalog | undefined;
  let models: readonly ProbedModel[] = saved?.models ?? [];
  let catalogUpdatedAt = typeof saved?.updatedAt === "number" ? saved.updatedAt : DEFAULT_MODEL_RELEASED_MS;
  let sourceConnection: ConnectionInfo | undefined = active.connection;

  const hasInitialCredentials = Boolean(sourceConnection || hasExplicitProfileConfig(active.profile));

  // Cold cache for an active/configured account: await the initial probe so models appear immediately.
  // Fresh unconfigured installs skip blocking startup probes and stay `activation: "auto"` until connected.
  if (models.length === 0 && hasInitialCredentials) {
    const outcome = await runProbe(initialKey, active.profile);
    if (outcome.ok && outcome.models.length > 0) {
      models = outcome.models;
      catalogUpdatedAt = now();
      await ctx.storage.set(initialKey, toJsonCatalog(models, catalogUpdatedAt));
      await reportConnectionStatus(ctx, providerID, sourceConnection, undefined);
    } else if (!outcome.ok) {
      await reportConnectionStatus(
        ctx,
        providerID,
        sourceConnection,
        buildNeedsAuthStatus(outcome.error, active.profile),
      );
    } else {
      await reportConnectionStatus(
        ctx,
        providerID,
        sourceConnection,
        buildNeedsAuthStatus(new Error("Antigravity returned no models. Sign in or check credentials."), active.profile),
      );
    }
  }

  await ctx.provider.transform((editor) => {
    const refMaps: ReadonlyMap<string, ReferenceModelInfo>[] = [];
    if (typeof editor.get === "function") {
      for (const refId of REFERENCE_PROVIDER_IDS) {
        const rec = editor.get(refId);
        if (rec?.models) {
          refMaps.push(rec.models as unknown as ReadonlyMap<string, ReferenceModelInfo>);
        }
      }
    }

    const shouldEnable = Boolean(
      sourceConnection || hasExplicitProfileConfig(active.profile) || models.length > 0,
    );

    editor.add({
      info: {
        id: providerID as never,
        canonical: "google" as never,
        integrationID: providerID as never,
        name: baseProfile.name,
        activation: shouldEnable ? "enabled" : "auto",
        package: `aisdk:${PROVIDER_PACKAGE}` as never,
        settings: {
          compaction: { type: "summary" as const },
          cache: buildCacheSettings(allowCacheWarming),
        },
      } as never,
      models: models.map((m) =>
        toOpenCodeModel(
          providerID,
          m,
          config.compactionHeadroomTokens,
          active.profile.authMode,
          allowCacheWarming,
          refMaps,
          catalogUpdatedAt,
        ),
      ) as never,
      ...(sourceConnection ? { sourceConnection } : {}),
    });
  });

  let providerWarmingGuardReg: DisposableRegistration | undefined;
  let modelWarmingGuardReg: DisposableRegistration | undefined;

  const registerModelWarmingGuard = async (): Promise<void> => {
    if (allowCacheWarming || typeof ctx.model?.transform !== "function") return;
    const prev = modelWarmingGuardReg;
    modelWarmingGuardReg = undefined;
    await prev?.dispose?.();
    const reg = await ctx.model.transform((editor) => {
      for (const candidate of editor.list(providerID)) {
        editor.update(providerID, candidate.id, (model) => {
          forceWarmingDisabledOnTarget(model as { settings?: unknown });
        });
      }
    });
    modelWarmingGuardReg = reg as DisposableRegistration | undefined;
  };

  const registerProviderWarmingGuard = async (): Promise<void> => {
    if (allowCacheWarming || typeof ctx.provider?.transform !== "function") return;
    const prev = providerWarmingGuardReg;
    providerWarmingGuardReg = undefined;
    await prev?.dispose?.();
    const reg = await ctx.provider.transform((editor) => {
      if (typeof editor.update !== "function") return;
      editor.update(providerID, (provider) => {
        forceWarmingDisabledOnTarget(provider as { settings?: unknown });
      });
    });
    providerWarmingGuardReg = reg as DisposableRegistration | undefined;
  };

  if (!allowCacheWarming) {
    await registerModelWarmingGuard();
  }

  let enforceInFlight: Promise<void> | undefined;
  let enforceBurstCount = 0;
  let enforceBurstWindowStart = 0;

  const enforceCacheWarming = async (): Promise<void> => {
    if (allowCacheWarming) return;
    if (enforceInFlight) {
      await enforceInFlight;
      return;
    }

    const task = (async () => {
      let providerNeedsOverride = false;
      let modelsNeedOverride = false;

      if (typeof ctx.provider?.list === "function") {
        const providerList = await ctx.provider.list().catch(() => undefined);
        const providersArr = Array.isArray(providerList)
          ? providerList
          : ((providerList as { data?: readonly unknown[] } | undefined)?.data ?? []);
        const currentProvider = providersArr.find(
          (p): p is { id?: string; settings?: { cache?: { warming?: unknown } } } =>
            Boolean(p && typeof p === "object" && (p as { id?: unknown }).id === providerID),
        );
        if (currentProvider && currentProvider.settings?.cache?.warming !== false) {
          providerNeedsOverride = true;
        }
      }

      if (typeof ctx.model?.list === "function") {
        const modelList = await ctx.model.list().catch(() => undefined);
        const modelsArr = Array.isArray(modelList)
          ? modelList
          : ((modelList as { data?: readonly unknown[] } | undefined)?.data ?? []);
        for (const item of modelsArr) {
          if (!item || typeof item !== "object") continue;
          const m = item as { providerID?: unknown; settings?: { cache?: { warming?: unknown } } };
          if (m.providerID !== providerID) continue;
          if (m.settings?.cache?.warming !== false) {
            modelsNeedOverride = true;
            break;
          }
        }
      }

      if (!providerNeedsOverride && !modelsNeedOverride) {
        enforceBurstCount = 0;
        return;
      }

      const ts = now();
      if (ts - enforceBurstWindowStart > 2_000) {
        enforceBurstWindowStart = ts;
        enforceBurstCount = 0;
      }
      if (enforceBurstCount >= 5) return;
      enforceBurstCount++;

      if (providerNeedsOverride) {
        await registerProviderWarmingGuard();
      }
      if (modelsNeedOverride) {
        await registerModelWarmingGuard();
      }
    })().finally(() => {
      if (enforceInFlight === task) {
        enforceInFlight = undefined;
      }
    });

    enforceInFlight = task;
    await task;
  };

  const dispose = async (): Promise<void> => {
    const pReg = providerWarmingGuardReg;
    const mReg = modelWarmingGuardReg;
    providerWarmingGuardReg = undefined;
    modelWarmingGuardReg = undefined;
    await Promise.allSettled([
      Promise.resolve(pReg?.dispose?.()),
      Promise.resolve(mReg?.dispose?.()),
    ]);
  };

  let refreshGen = 0;

  const refresh = async (): Promise<void> => {
    const gen = ++refreshGen;
    const next = await resolveActive();
    if (gen !== refreshGen) return;

    const prevKey = catalogStorageKey(active.profile, connectionIdOf(active.connection));
    const nextKey = catalogStorageKey(next.profile, connectionIdOf(next.connection));
    active = next;
    sourceConnection = next.connection;

    const hasNextCredentials = Boolean(sourceConnection || hasExplicitProfileConfig(next.profile));

    // Immediately switch to the newly active account's cached catalog (or clear stale models).
    if (nextKey !== prevKey) {
      const cached = (await ctx.storage.get(nextKey)) as StoredCatalog | undefined;
      if (gen !== refreshGen) return;
      models = cached?.models && cached.models.length > 0 ? cached.models : [];
      catalogUpdatedAt = typeof cached?.updatedAt === "number" ? cached.updatedAt : DEFAULT_MODEL_RELEASED_MS;
      await ctx.provider.reload();
    }

    if (!hasNextCredentials) {
      if (models.length > 0) {
        models = [];
        await ctx.provider.reload();
      }
      return;
    }

    const outcome = await runProbe(nextKey, next.profile);
    if (gen !== refreshGen) return;
    if (!outcome.ok) {
      await reportConnectionStatus(
        ctx,
        providerID,
        sourceConnection,
        buildNeedsAuthStatus(outcome.error, next.profile),
      );
      return;
    }
    if (outcome.models.length === 0) {
      await reportConnectionStatus(
        ctx,
        providerID,
        sourceConnection,
        buildNeedsAuthStatus(new Error("Antigravity returned no models. Sign in or check credentials."), next.profile),
      );
      return;
    }

    await reportConnectionStatus(ctx, providerID, sourceConnection, undefined);

    const changed = nextKey !== prevKey || JSON.stringify(outcome.models) !== JSON.stringify(models);
    models = outcome.models;
    catalogUpdatedAt = now();
    // Always persist updatedAt so the warm-cache TTL resets even when the catalog is unchanged.
    await ctx.storage.set(nextKey, toJsonCatalog(models, catalogUpdatedAt));
    if (!changed) return;
    await ctx.provider.reload();
  };

  // Warm cache: refresh asynchronously only when the cached catalog is stale beyond TTL.
  if (saved?.models && saved.models.length > 0 && hasInitialCredentials) {
    const lastUpdatedAt = typeof saved.updatedAt === "number" ? saved.updatedAt : 0;
    const isStale = ttlMs <= 0 || now() - lastUpdatedAt >= ttlMs;
    if (isStale) {
      void refresh().catch(() => undefined);
    }
  }

  return { refresh, enforceCacheWarming, dispose };
}
