import { Plugin } from "@opencode/plugin";
import { profileProviderId, resolvePluginConfig } from "./config.js";
import { registerProfileHooks } from "./hooks.js";
import {
  registerProfileIntegration,
  resolveActiveProfile,
  resolveActiveProfileWithConnection,
} from "./integration.js";
import { registerProfileProvider } from "./provider.js";
import { registerQuotaAdvertisement } from "./quota.js";
import { createPluginSessionBindingStore } from "./session-store.js";
import { SessionManager } from "./sessions.js";

export const ID = "opencode.provider.antigravity-agent";

export default Plugin.define({
  id: ID,
  setup: async (ctx) => {
    const config = resolvePluginConfig(ctx.options as Readonly<Record<string, unknown>> | undefined);
    const bindingStore = createPluginSessionBindingStore(ctx.storage);
    const managers = new Map<string, SessionManager>();
    const refreshers = new Map<string, () => Promise<void>>();

    await Promise.all(
      config.profiles.map(async (profile) => {
        const resolveProfile = () => resolveActiveProfile(ctx, profile);
        const resolveActive = () => resolveActiveProfileWithConnection(ctx, profile);
        const sessions = new SessionManager(config, profile, ctx.location.directory, resolveProfile, bindingStore);
        managers.set(profile.id, sessions);

        const { refresh } = await registerProfileProvider(ctx, config, profile, resolveActive);
        refreshers.set(profileProviderId(profile), refresh);

        await registerProfileIntegration(ctx, config, profile, refresh);
        await registerProfileHooks(ctx, profile, sessions);
      }),
    );

    const quotaService = await registerQuotaAdvertisement(ctx, config, (p) => resolveActiveProfile(ctx, p));

    // Clean up live `agy acp` sessions on session deletion and refresh models/quota on account switches.
    const abortEvents = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.deleted", "credential.switched", "credential.updated"],
        })) {
          if (abortEvents.signal.aborted) break;
          if (event.type === "session.deleted") {
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID;
            if (!sessionID) continue;
            await Promise.all([...managers.values()].map((m) => m.retire(sessionID, { dropBinding: true })));
          } else {
            const integrationID = (event.data as { integrationID?: string } | undefined)?.integrationID;
            if (!integrationID) continue;
            const refresh = refreshers.get(integrationID);
            if (refresh) {
              const matched = config.profiles.find((p) => profileProviderId(p) === integrationID);
              if (matched) {
                // Retire live sessions and clear persisted bindings for the previous account on this profile only.
                const mgr = managers.get(matched.id);
                if (mgr) {
                  await mgr.closeAll();
                  await mgr.clearBindings();
                }
              }
              void refresh().catch(() => undefined);
              if (matched) {
                void quotaService.getForProfile(matched, { refresh: true }).catch(() => undefined);
              }
            }
          }
        }
      } catch {
        // Subscription ended on plugin unload.
      }
    })();

    return async () => {
      abortEvents.abort();
      await Promise.all([...managers.values()].map((m) => m.closeAll()));
    };
  },
});

export * from "./config.js";
export { AgyAcpClient } from "./acp/client.js";
export { probeProfile } from "./acp/probe.js";
export {
  fetchProfileQuota,
  formatQuotaReport,
  formatQuotaSnapshot,
  parseAgyUsageJson,
  quotaAccountScope,
} from "./acp/quota.js";
export { OpenCodeMcpServer } from "./mcp/server.js";
export { PendingTools } from "./mcp/pending.js";
export { decideSync } from "./sync/decide.js";
export { fingerprintPrompt, fingerprintSystemPrompt } from "./sync/fingerprint.js";
export {
  createMemorySessionBindingStore,
  createPluginSessionBindingStore,
  type PersistedSessionBinding,
  type SessionBindingStore,
} from "./session-store.js";
