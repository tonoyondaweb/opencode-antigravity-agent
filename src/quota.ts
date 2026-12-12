import type { Plugin } from "@opencode/plugin";
import {
  fetchProfileQuota,
  formatQuotaReport,
  type ProfileQuotaSnapshot,
  quotaAccountScope,
} from "./acp/quota.js";
import type { PluginConfig, ProfileConfig } from "./config.js";
import {
  AntigravityQuotaRpc,
  type AntigravityQuotaListInput,
  type AntigravityQuotaListOutput,
} from "./rpc.js";

type PluginContext = Plugin.Context;

export const QUOTA_CACHE_TTL_MS = 60_000;
const POST_TURN_MIN_AGE_MS = 30_000;
const PREWARM_DELAY_MS = 1_200;

function quotaStorageKey(profile: ProfileConfig): string {
  return `quota:${profile.id}:${quotaAccountScope(profile)}`;
}

export interface QuotaServiceOptions {
  readonly fetchQuota?: (config: PluginConfig, profile: ProfileConfig) => Promise<ProfileQuotaSnapshot>;
  readonly now?: () => number;
  readonly ttlMs?: number;
  readonly prewarmDelayMs?: number | null;
}

export interface QuotaService {
  readonly getForProfile: (
    baseProfile: ProfileConfig,
    options?: { readonly refresh?: boolean; readonly allowStale?: boolean },
  ) => Promise<ProfileQuotaSnapshot>;
  readonly getAll: (options?: {
    readonly profileId?: string;
    readonly refresh?: boolean;
    readonly allowStale?: boolean;
  }) => Promise<readonly ProfileQuotaSnapshot[]>;
  readonly refreshInBackground: (options?: {
    readonly profileId?: string;
    readonly minAgeMs?: number;
  }) => void;
  readonly notifyUpdated: (profileId?: string) => Promise<void>;
  readonly dispose: () => Promise<void>;
}

/**
 * Registers per-account isolated quota advertisement in OpenCode:
 * - Native OpenCode tool `antigravity_quota` (usable by agents or scripts)
 * - Slash command `/antigravity-quota` (prints per-account quota table directly into chat)
 * - Plugin RPC `antigravity.quota` with stale-while-revalidate (SWR), singleflight
 *   deduplication, and background pre-warming so UI views open instantly without waiting
 *   for `agy usage --json` (~6-7s cold).
 */
export async function registerQuotaAdvertisement(
  ctx: PluginContext,
  config: PluginConfig,
  resolveProfileFor: (profile: ProfileConfig) => Promise<ProfileConfig>,
  serviceOptions?: QuotaServiceOptions,
): Promise<QuotaService> {
  const fetchQuota = serviceOptions?.fetchQuota ?? fetchProfileQuota;
  const now = serviceOptions?.now ?? Date.now;
  const ttlMs = serviceOptions?.ttlMs ?? QUOTA_CACHE_TTL_MS;
  const prewarmDelayMs = serviceOptions?.prewarmDelayMs === undefined ? PREWARM_DELAY_MS : serviceOptions.prewarmDelayMs;

  const memoryCache = new Map<string, ProfileQuotaSnapshot>();
  const inFlight = new Map<string, Promise<ProfileQuotaSnapshot>>();
  let disposed = false;

  const readCached = async (key: string): Promise<ProfileQuotaSnapshot | undefined> => {
    const inMem = memoryCache.get(key);
    if (inMem) return inMem;
    const stored = (await ctx.storage.get(key).catch(() => undefined)) as ProfileQuotaSnapshot | undefined;
    if (stored && stored.status === "ok") {
      memoryCache.set(key, stored);
      return stored;
    }
    return undefined;
  };

  let emitUpdated: (profileId?: string) => Promise<void> = async () => undefined;

  const fetchDeduped = (
    effective: ProfileConfig,
    key: string,
    emitOnFinish: boolean,
  ): Promise<ProfileQuotaSnapshot> => {
    const existing = inFlight.get(key);
    if (existing) return existing;

    const run = (async () => {
      try {
        const fresh = await fetchQuota(config, effective);
        if (fresh.status === "ok") {
          memoryCache.set(key, fresh);
          await ctx.storage.set(key, fresh as never).catch(() => undefined);
          if (emitOnFinish && !disposed) {
            void emitUpdated(effective.id);
          }
        }
        return fresh;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, run);
    return run;
  };

  const getForProfile = async (
    baseProfile: ProfileConfig,
    options?: { readonly refresh?: boolean; readonly allowStale?: boolean },
  ): Promise<ProfileQuotaSnapshot> => {
    const effective = await resolveProfileFor(baseProfile);
    const key = quotaStorageKey(effective);
    const allowStale = options?.allowStale !== false;

    if (!options?.refresh) {
      const cached = await readCached(key);
      if (cached && cached.status === "ok") {
        const age = now() - cached.fetchedAt;
        if (age < ttlMs) {
          return cached;
        }
        if (allowStale) {
          // Stale-while-revalidate: return cached snapshot immediately and refresh in background.
          if (!disposed) {
            void fetchDeduped(effective, key, true).catch(() => undefined);
          }
          return cached;
        }
      }
    }

    return fetchDeduped(effective, key, false);
  };

  const getAll = async (options?: {
    readonly profileId?: string;
    readonly refresh?: boolean;
    readonly allowStale?: boolean;
  }): Promise<readonly ProfileQuotaSnapshot[]> => {
    const targets = options?.profileId
      ? config.profiles.filter(
          (p) => p.id === options.profileId || p.name.toLowerCase() === options.profileId!.toLowerCase(),
        )
      : config.profiles;
    return Promise.all(
      targets.map((p) =>
        getForProfile(p, {
          refresh: options?.refresh,
          allowStale: options?.allowStale,
        }),
      ),
    );
  };

  const refreshInBackground = (options?: { readonly profileId?: string; readonly minAgeMs?: number }): void => {
    if (disposed) return;
    const minAgeMs = options?.minAgeMs ?? POST_TURN_MIN_AGE_MS;
    const targets = options?.profileId
      ? config.profiles.filter(
          (p) => p.id === options.profileId || p.name.toLowerCase() === options.profileId!.toLowerCase(),
        )
      : config.profiles;

    for (const baseProfile of targets) {
      void (async () => {
        if (disposed) return;
        const effective = await resolveProfileFor(baseProfile);
        const key = quotaStorageKey(effective);
        const cached = await readCached(key);
        if (cached && cached.status === "ok" && now() - cached.fetchedAt < minAgeMs) {
          return;
        }
        await fetchDeduped(effective, key, true);
      })().catch(() => undefined);
    }
  };

  // 1. Register native OpenCode tool `antigravity_quota`
  await ctx.tool.transform((editor) => {
    editor.add({
      name: "antigravity_quota",
      description:
        "Inspect live Antigravity account usage quota (5-hour and weekly limits remaining + reset times), isolated per registered account profile.",
      input: {
        type: "object",
        properties: {
          profileId: {
            type: "string",
            description:
              "Optional Antigravity profile ID (e.g. 'default', 'business', 'personal'). Omit to inspect all registered profiles.",
          },
          refresh: {
            type: "boolean",
            description: "Bypass the 60s per-account cache and fetch fresh quota directly from agy usage.",
          },
        },
      },
      execute: async (rawInput: unknown) => {
        const input = (rawInput ?? {}) as { profileId?: string; refresh?: boolean };
        const requestedProfile =
          typeof input.profileId === "string" && input.profileId.trim() ? input.profileId.trim() : undefined;
        const snapshots = await getAll({
          profileId: requestedProfile,
          refresh: input.refresh === true,
          allowStale: input.refresh !== true,
        });
        const report =
          requestedProfile && snapshots.length === 0 && config.profiles.length > 0
            ? `Unknown Antigravity profile "${requestedProfile}". Available profiles: ${config.profiles.map((p) => p.id).join(", ")}.`
            : formatQuotaReport(snapshots);
        return {
          content: report,
          metadata: {
            accounts: snapshots,
          },
        };
      },
    } as never);
  });

  // 2. Register slash command `/antigravity-quota`
  await ctx.command.transform((editor) => {
    editor.add({
      name: "antigravity-quota",
      description: "Show live Antigravity quota remaining (5h & weekly) per registered account",
      execute: async (invocation) => {
        const promptRecord = invocation.prompt as unknown as { text?: unknown };
        const rawText = typeof promptRecord.text === "string" ? promptRecord.text.trim() : "";
        const argText = rawText.replace(/^\/?antigravity-quota\b/i, "").trim();
        const snapshots = await getAll({
          profileId: argText || undefined,
          refresh: true,
        });
        const report =
          argText && snapshots.length === 0 && config.profiles.length > 0
            ? `Unknown Antigravity profile "${argText}". Available profiles: ${config.profiles.map((p) => p.id).join(", ")}.`
            : formatQuotaReport(snapshots);
        await ctx.session.synthetic({
          sessionID: invocation.sessionID,
          text: report,
        } as never);
      },
    });
  });

  // 3. Register Plugin RPC `antigravity.quota` so GUI panels / other plugins can read cached or refreshed snapshots
  const rpcRegistration =
    typeof ctx.rpc?.register === "function"
      ? await ctx.rpc.register(AntigravityQuotaRpc, {
          list: async (rawInput) => {
            const input = (rawInput ?? {}) as AntigravityQuotaListInput;
            const requestedProfile =
              typeof input.profileId === "string" && input.profileId.trim() ? input.profileId.trim() : undefined;
            const accounts = await getAll({
              profileId: requestedProfile,
              refresh: input.refresh === true,
              allowStale: input.refresh !== true,
            });
            // Strip any undefined properties (including from previously cached snapshots)
            // so strict OpenCode RPC JSON schema validation always succeeds.
            const sanitizedAccounts = JSON.parse(JSON.stringify(accounts)) as ProfileQuotaSnapshot[];
            const output: AntigravityQuotaListOutput = {
              accounts: sanitizedAccounts,
              fetchedAt: now(),
            };
            return output;
          },
        })
      : undefined;

  const notifyUpdated = async (profileId?: string) => {
    if (!rpcRegistration || disposed) return;
    const payload = profileId ? { profileId, fetchedAt: now() } : { fetchedAt: now() };
    await rpcRegistration.events.emit("updated", payload).catch(() => undefined);
  };
  emitUpdated = notifyUpdated;

  // Non-blocking startup pre-warm so cached snapshots are hydrated into memory and refreshed in background.
  let prewarmTimer: ReturnType<typeof setTimeout> | undefined;
  if (prewarmDelayMs !== null && prewarmDelayMs >= 0 && config.profiles.length > 0) {
    prewarmTimer = setTimeout(() => {
      prewarmTimer = undefined;
      refreshInBackground({ minAgeMs: ttlMs });
    }, prewarmDelayMs);
    if (typeof (prewarmTimer as { unref?: () => void }).unref === "function") {
      (prewarmTimer as { unref: () => void }).unref();
    }
  }

  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    if (prewarmTimer !== undefined) {
      clearTimeout(prewarmTimer);
      prewarmTimer = undefined;
    }
    if (rpcRegistration) {
      await rpcRegistration.dispose().catch(() => undefined);
    }
  };

  return { getForProfile, getAll, refreshInBackground, notifyUpdated, dispose };
}
