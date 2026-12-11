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

interface StoredCatalog {
  readonly models: readonly ProbedModel[];
}

function catalogStorageKey(profile: ProfileConfig): string {
  const scope = profile.geminiDir ?? profile.authMode;
  return `catalog:${profile.id}:${scope}`;
}

function toJsonCatalog(models: readonly ProbedModel[]) {
  return {
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      efforts: [...m.efforts],
      contextWindow: m.contextWindow,
    })),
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
  return Promise.race([
    probeProfile(config, profile, cwd).then((p) => p.models),
    new Promise<readonly ProbedModel[]>((resolve) => setTimeout(() => resolve([]), timeoutMs)),
  ]).catch(() => []);
}

export async function registerProfileProvider(
  ctx: PluginContext,
  config: PluginConfig,
  baseProfile: ProfileConfig,
  resolveActive: () => Promise<ActiveProfileResolution> = async () => ({ profile: baseProfile }),
): Promise<{ readonly refresh: () => Promise<void> }> {
  const providerID = profileProviderId(baseProfile);
  let active = await resolveActive();
  const saved = (await ctx.storage.get(catalogStorageKey(active.profile))) as StoredCatalog | undefined;
  let models: readonly ProbedModel[] = saved?.models ?? [];
  let sourceConnection: ConnectionInfo | undefined = active.connection;

  // Cold cache for this active account: await the initial probe so models appear immediately.
  if (models.length === 0) {
    const discovered = await probeWithTimeout(config, active.profile, ctx.location.directory);
    if (discovered.length > 0) {
      models = discovered;
      await ctx.storage.set(catalogStorageKey(active.profile), toJsonCatalog(models));
    }
  }

  await ctx.provider.transform((editor) => {
    editor.add({
      info: {
        id: providerID as never,
        integrationID: providerID as never,
        name: baseProfile.name,
        activation: "enabled",
        package: `aisdk:${PROVIDER_PACKAGE}` as never,
      } as never,
      models: models.map((m) => toOpenCodeModel(providerID, m, config.compactionHeadroomTokens)) as never,
      ...(sourceConnection ? { sourceConnection } : {}),
    });
  });

  const refresh = async (): Promise<void> => {
    const next = await resolveActive();
    const prevKey = catalogStorageKey(active.profile);
    const nextKey = catalogStorageKey(next.profile);
    active = next;
    sourceConnection = next.connection;

    // Immediately show cached catalog for the newly active account if we already have it.
    if (nextKey !== prevKey) {
      const cached = (await ctx.storage.get(nextKey)) as StoredCatalog | undefined;
      if (cached?.models && cached.models.length > 0) {
        models = cached.models;
        await ctx.provider.reload();
      }
    }

    const discovered = await probeWithTimeout(config, next.profile, ctx.location.directory);
    if (discovered.length === 0) return;
    if (nextKey === prevKey && JSON.stringify(discovered) === JSON.stringify(models)) return;
    models = discovered;
    await ctx.storage.set(nextKey, toJsonCatalog(models));
    await ctx.provider.reload();
  };

  // Warm cache: refresh asynchronously in the background without blocking startup.
  if (saved?.models && saved.models.length > 0) {
    void refresh();
  }

  return { refresh };
}
