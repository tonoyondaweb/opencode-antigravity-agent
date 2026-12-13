import { Plugin } from "@opencode/plugin";
import { isCacheWarmingAllowed, profileProviderId, resolvePluginConfig, resolveTitleModel } from "./config.js";
import { registerProfileHooks } from "./hooks.js";
import {
  buildNeedsAuthStatus,
  ensureConfiguredProfileConnection,
  registerProfileIntegration,
  reportConnectionStatus,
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
    const managersByProvider = new Map<string, SessionManager>();
    const refreshers = new Map<string, () => Promise<void>>();
    const warmingEnforcers: Array<() => Promise<void>> = [];
    const providerDisposers: Array<() => Promise<void>> = [];

    await Promise.all(
      config.profiles.map(async (profile) => {
        const providerID = profileProviderId(profile);
        const allowCacheWarming = isCacheWarmingAllowed(config, profile);
        const resolveProfile = () => resolveActiveProfile(ctx, profile);
        const resolveActive = () => resolveActiveProfileWithConnection(ctx, profile);
        let hasReportedAuthError = false;

        const sessions = new SessionManager(config, profile, ctx.location.directory, resolveProfile, bindingStore, {
          onAuthError: async (err) => {
            hasReportedAuthError = true;
            const active = await resolveActive();
            await reportConnectionStatus(
              ctx,
              providerID,
              active.connection,
              buildNeedsAuthStatus(err, active.profile),
            );
          },
          onTurnSuccess: async () => {
            if (!hasReportedAuthError) return;
            hasReportedAuthError = false;
            const active = await resolveActive();
            await reportConnectionStatus(ctx, providerID, active.connection, undefined);
          },
        });
        managers.set(profile.id, sessions);
        managersByProvider.set(providerID, sessions);

        // Register integration methods and sync any pre-configured opencode.json profile connection
        // before registering the provider so sourceConnection & connection status are immediately active.
        let triggerRefresh: (() => Promise<void>) | undefined;
        await registerProfileIntegration(ctx, config, profile, async () => {
          await triggerRefresh?.();
        });
        await ensureConfiguredProfileConnection(ctx, profile);

        const { refresh, enforceCacheWarming, dispose } = await registerProfileProvider(
          ctx,
          config,
          profile,
          resolveActive,
        );
        triggerRefresh = refresh;
        refreshers.set(providerID, refresh);
        if (!allowCacheWarming) {
          warmingEnforcers.push(enforceCacheWarming);
        }
        providerDisposers.push(dispose);

        await registerProfileHooks(ctx, profile, sessions, {
          allowCacheWarming,
          titleModel: resolveTitleModel(config, profile),
          resolveSessionManager: (targetProviderID) => managersByProvider.get(targetProviderID),
        });
      }),
    );

    const quotaService = await registerQuotaAdvertisement(ctx, config, (p) => resolveActiveProfile(ctx, p));

    const abortEvents = new AbortController();
    const runWarmingEnforcers = async () => {
      if (warmingEnforcers.length === 0 || abortEvents.signal.aborted) return;
      await Promise.allSettled(warmingEnforcers.map((fn) => fn()));
    };

    // Re-check cache warming enforcement once post-boot plugins (e.g. `opencode.config.provider`)
    // have finished registering their config overlays.
    const postBootEnforceTimer =
      warmingEnforcers.length > 0
        ? setTimeout(() => {
            if (!abortEvents.signal.aborted) {
              void runWarmingEnforcers();
            }
          }, 0)
        : undefined;
    postBootEnforceTimer?.unref?.();

    // Clean up live `agy acp` sessions on session deletion, enforce cache warming policy across
    // config reloads, and refresh models/quota on account switches.
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.deleted",
            "session.idle",
            "session.execution.interrupted",
            "session.execution.failed",
            "provider.updated",
            "model.updated",
            "credential.switched",
            "credential.updated",
          ],
        })) {
          if (abortEvents.signal.aborted) break;
          if (event.type === "provider.updated" || event.type === "model.updated") {
            await runWarmingEnforcers();
          } else if (event.type === "session.deleted") {
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID;
            if (!sessionID) continue;
            await Promise.all([...managers.values()].map((m) => m.retire(sessionID, { dropBinding: true })));
          } else if (event.type === "session.idle") {
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID;
            if (sessionID) {
              for (const m of managers.values()) {
                m.markIdle(sessionID);
              }
            }
            // Keep quota warm after completed turns (throttled & non-blocking).
            quotaService.refreshInBackground();
          } else if (
            event.type === "session.execution.interrupted" ||
            event.type === "session.execution.failed"
          ) {
            // `experimental.idle` does not run after interruption or failure; notify managers
            // so any paused `PendingTools` / in-flight `agy acp` turn is cancelled and reaped immediately.
            const sessionID = (event.data as { sessionID?: string } | undefined)?.sessionID;
            if (!sessionID) continue;
            for (const m of managers.values()) {
              m.markIdle(sessionID);
            }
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
                void quotaService
                  .getForProfile(matched, { refresh: true })
                  .then(() => quotaService.notifyUpdated(matched.id))
                  .catch(() => undefined);
              }
            }
          }
        }
      } catch {
        // Subscription ended on plugin unload.
      }
    })();

    return async () => {
      if (postBootEnforceTimer) clearTimeout(postBootEnforceTimer);
      abortEvents.abort();
      await Promise.allSettled(providerDisposers.map((fn) => fn()));
      await quotaService.dispose();
      await Promise.all([...managers.values()].map((m) => m.closeAll()));
    };
  },
});

export * from "./config.js";
export { AgyAcpClient } from "./acp/client.js";
export { classifyAgyError, parseRetryAfterMs, toAntigravityApiError } from "./acp/errors.js";
export { probeProfile } from "./acp/probe.js";
export {
  fetchProfileQuota,
  formatQuotaReport,
  formatQuotaSnapshot,
  parseAgyUsageJson,
  quotaAccountScope,
} from "./acp/quota.js";
export {
  AntigravityQuotaRpc,
  type AntigravityQuotaListInput,
  type AntigravityQuotaListOutput,
  type AntigravityQuotaUpdatedEvent,
} from "./rpc.js";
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
