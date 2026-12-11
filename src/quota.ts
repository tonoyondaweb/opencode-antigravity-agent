import type { Plugin } from "@opencode/plugin";
import {
  fetchProfileQuota,
  formatQuotaReport,
  type ProfileQuotaSnapshot,
  quotaAccountScope,
} from "./acp/quota.js";
import type { PluginConfig, ProfileConfig } from "./config.js";

type PluginContext = Plugin.Context;

const QUOTA_CACHE_TTL_MS = 60_000;

function quotaStorageKey(profile: ProfileConfig): string {
  return `quota:${profile.id}:${quotaAccountScope(profile)}`;
}

export interface QuotaService {
  readonly getForProfile: (
    baseProfile: ProfileConfig,
    options?: { readonly refresh?: boolean },
  ) => Promise<ProfileQuotaSnapshot>;
  readonly getAll: (options?: {
    readonly profileId?: string;
    readonly refresh?: boolean;
  }) => Promise<readonly ProfileQuotaSnapshot[]>;
}

/**
 * Registers per-account isolated quota advertisement in OpenCode:
 * - Native OpenCode tool `antigravity_quota` (usable by agents or scripts)
 * - Slash command `/antigravity-quota` (prints per-account quota table directly into chat)
 * - Isolated per-account cache in `ctx.storage` keyed by `(profile.id, accountScope)`
 */
export async function registerQuotaAdvertisement(
  ctx: PluginContext,
  config: PluginConfig,
  resolveProfileFor: (profile: ProfileConfig) => Promise<ProfileConfig>,
): Promise<QuotaService> {
  const getForProfile = async (
    baseProfile: ProfileConfig,
    options?: { readonly refresh?: boolean },
  ): Promise<ProfileQuotaSnapshot> => {
    const effective = await resolveProfileFor(baseProfile);
    const key = quotaStorageKey(effective);

    if (!options?.refresh) {
      const cached = (await ctx.storage.get(key).catch(() => undefined)) as ProfileQuotaSnapshot | undefined;
      if (cached && cached.status === "ok" && Date.now() - cached.fetchedAt < QUOTA_CACHE_TTL_MS) {
        return cached;
      }
    }

    const fresh = await fetchProfileQuota(config, effective);
    if (fresh.status === "ok") {
      await ctx.storage.set(key, fresh as never).catch(() => undefined);
    }
    return fresh;
  };

  const getAll = async (options?: {
    readonly profileId?: string;
    readonly refresh?: boolean;
  }): Promise<readonly ProfileQuotaSnapshot[]> => {
    const targets = options?.profileId
      ? config.profiles.filter((p) => p.id === options.profileId || p.name.toLowerCase() === options.profileId!.toLowerCase())
      : config.profiles;
    return Promise.all(targets.map((p) => getForProfile(p, { refresh: options?.refresh })));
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
            description: "Optional Antigravity profile ID (e.g. 'default', 'business', 'personal'). Omit to inspect all registered profiles.",
          },
          refresh: {
            type: "boolean",
            description: "Bypass the 60s per-account cache and fetch fresh quota directly from agy usage.",
          },
        },
      },
      execute: async (rawInput: unknown) => {
        const input = (rawInput ?? {}) as { profileId?: string; refresh?: boolean };
        const requestedProfile = typeof input.profileId === "string" && input.profileId.trim() ? input.profileId.trim() : undefined;
        const snapshots = await getAll({
          profileId: requestedProfile,
          refresh: input.refresh === true,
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

  return { getForProfile, getAll };
}
