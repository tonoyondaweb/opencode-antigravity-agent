import type { ConnectionInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { probeProfile, type ProbedModel } from "./acp/probe.js";
import {
  type PluginConfig,
  type ProfileConfig,
  profileProviderId,
  PROVIDER_PACKAGE,
} from "./config.js";
import type { ActiveProfileResolution } from "./integration.js";

type PluginContext = Plugin.Context;

export const DEFAULT_CATALOG_REFRESH_TTL_MS = 60 * 60_000;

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

const inFlightProbes = new Map<string, Promise<readonly ProbedModel[]>>();

function connectionIdOf(connection?: ConnectionInfo): string | undefined {
  return connection && "id" in connection && typeof connection.id === "string" ? connection.id : undefined;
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

function toOpenCodeModel(
  providerID: string,
  model: ProbedModel,
  compactionHeadroomTokens: number,
) {
  // Advertise slightly below Antigravity's internal ceiling so OpenCode's compaction
  // always fires first and Antigravity's native auto-compaction never preempts it.
  const effectiveContext = Math.max(32_000, model.contextWindow - compactionHeadroomTokens);
  return {
    id: model.id,
    modelID: model.id,
    providerID,
    name: model.name,
    limit: {
      context: effectiveContext,
      output: 0,
    },
    capabilities: {
      tools: true,
      input: ["text", "image", "audio"] as const,
      output: ["text"] as const,
    },
    variants: model.efforts.map((effort) => ({
      id: effort,
      settings: { effort },
    })),
    time: { released: 0 },
    cost: [],
    status: "active" as const,
    enabled: true,
  };
}

async function probeWithTimeout(
  config: PluginConfig,
  profile: ProfileConfig,
  cwd: string,
  timeoutMs = 15_000,
): Promise<readonly ProbedModel[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probeProfile(config, profile, cwd).then((p) => p.models),
      new Promise<readonly ProbedModel[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
  } catch {
    return [];
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function registerProfileProvider(
  ctx: PluginContext,
  config: PluginConfig,
  baseProfile: ProfileConfig,
  resolveActive: () => Promise<ActiveProfileResolution> = async () => ({ profile: baseProfile }),
  options?: RegisterProfileProviderOptions,
): Promise<{ readonly refresh: () => Promise<void> }> {
  const providerID = profileProviderId(baseProfile);
  const ttlMs = options?.catalogRefreshTtlMs ?? DEFAULT_CATALOG_REFRESH_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const runProbe = async (key: string, profile: ProfileConfig): Promise<readonly ProbedModel[]> => {
    if (options?.probe) {
      return options.probe(config, profile, ctx.location.directory).catch(() => []);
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
  let sourceConnection: ConnectionInfo | undefined = active.connection;

  // Cold cache for this active account: await the initial probe so models appear immediately.
  if (models.length === 0) {
    const discovered = await runProbe(initialKey, active.profile);
    if (discovered.length > 0) {
      models = discovered;
      await ctx.storage.set(initialKey, toJsonCatalog(models, now()));
    }
  }

  await ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: providerID as never,
        canonical: "google" as never,
        integrationID: providerID as never,
        name: baseProfile.name,
        activation: "enabled",
        package: `aisdk:${PROVIDER_PACKAGE}` as never,
      } as never,
      models: models.map((m) => toOpenCodeModel(providerID, m, config.compactionHeadroomTokens)) as never,
      ...(sourceConnection ? { sourceConnection } : {}),
    });
  });

  let refreshGen = 0;

  const refresh = async (): Promise<void> => {
    const gen = ++refreshGen;
    const next = await resolveActive();
    if (gen !== refreshGen) return;

    const prevKey = catalogStorageKey(active.profile, connectionIdOf(active.connection));
    const nextKey = catalogStorageKey(next.profile, connectionIdOf(next.connection));
    active = next;
    sourceConnection = next.connection;

    // Immediately switch to the newly active account's cached catalog (or clear stale models).
    if (nextKey !== prevKey) {
      const cached = (await ctx.storage.get(nextKey)) as StoredCatalog | undefined;
      if (gen !== refreshGen) return;
      models = cached?.models && cached.models.length > 0 ? cached.models : [];
      await ctx.provider.reload();
    }

    const discovered = await runProbe(nextKey, next.profile);
    if (gen !== refreshGen) return;
    if (discovered.length === 0) return;

    const changed = nextKey !== prevKey || JSON.stringify(discovered) !== JSON.stringify(models);
    models = discovered;
    // Always persist updatedAt so the warm-cache TTL resets even when the catalog is unchanged.
    await ctx.storage.set(nextKey, toJsonCatalog(models, now()));
    if (!changed) return;
    await ctx.provider.reload();
  };

  // Warm cache: refresh asynchronously only when the cached catalog is stale beyond TTL.
  if (saved?.models && saved.models.length > 0) {
    const lastUpdatedAt = typeof saved.updatedAt === "number" ? saved.updatedAt : 0;
    const isStale = ttlMs <= 0 || now() - lastUpdatedAt >= ttlMs;
    if (isStale) {
      void refresh().catch(() => undefined);
    }
  }

  return { refresh };
}
