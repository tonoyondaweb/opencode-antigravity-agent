import type { Plugin } from "@opencode/plugin";
import {
  extractProviderRuntimeOverrides,
  parseAntigravityTitleModel,
  type ProfileConfig,
  profileProviderId,
  PROVIDER_PACKAGE,
  type TitleModelConfig,
} from "./config.js";
import { AntigravityLanguageModel } from "./language-model/model.js";
import {
  FORK_SESSION_HEADER,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
} from "./language-model/request-kind.js";
import type { SessionManager } from "./sessions.js";

type PluginContext = Plugin.Context;

function shouldDisableRetry(error: unknown): boolean {
  if (error && typeof error === "object") {
    const rec = error as Record<string, unknown>;
    const status =
      typeof rec.status === "number"
        ? rec.status
        : typeof rec.statusCode === "number"
          ? rec.statusCode
          : undefined;
    if (status === 400 || status === 401 || status === 403 || status === 404 || status === 429) {
      return true;
    }
    if (rec.isRetryable === false) {
      return true;
    }
    const type = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
    if (type === "aborted" || type === "auth" || type === "rate_limit" || type === "quota") {
      return true;
    }
  }

  const msg =
    typeof (error as { message?: unknown })?.message === "string"
      ? (error as { message: string }).message
      : JSON.stringify(error ?? "");
  return /(quota|rate limit|not logged in|not authenticated|authentication required|authentication failed|unauthorized|forbidden|aborted|cancelled)/i.test(msg);
}

export interface RegisterProfileHooksOptions {
  /** Whether OpenCode cache warming is permitted for this profile (defaults to `false`). */
  readonly allowCacheWarming?: boolean;
  /**
   * Optional Antigravity model used to generate session titles when OpenCode's `agents.title.model`
   * is not set. Falls back seamlessly to the session's active Antigravity model if unset or failing.
   */
  readonly titleModel?: TitleModelConfig;
  /** Optional lookup for routing `titleModel` to another Antigravity profile's `SessionManager`. */
  readonly resolveSessionManager?: (providerID: string) => SessionManager | undefined;
}

export async function registerProfileHooks(
  ctx: PluginContext,
  profile: ProfileConfig,
  sessions: SessionManager,
  options?: RegisterProfileHooksOptions,
): Promise<void> {
  const providerID = profileProviderId(profile);
  const allowCacheWarming = options?.allowCacheWarming === true;
  const titleModel = options?.titleModel;

  // 1. Supply our LanguageModelV3 adapter for this Antigravity profile, honoring standard
  //    `providers.<id>` overrides (`event.options`) just like native OpenCode providers.
  await ctx.aisdk.hook(
    "sdk",
    (event) => {
      if (event.package !== PROVIDER_PACKAGE) return;
      if (event.model.providerID !== providerID) return;
      const overrides = extractProviderRuntimeOverrides(
        event.options as Readonly<Record<string, unknown>> | undefined,
      );
      const effectiveTitleModel = overrides?.titleModel
        ? parseAntigravityTitleModel(overrides.titleModel, providerID)
        : titleModel;
      event.sdk = {
        languageModel: (modelID: string) =>
          new AntigravityLanguageModel(providerID, modelID, sessions, overrides, allowCacheWarming, {
            titleModel: effectiveTitleModel,
            resolveSessionManager: options?.resolveSessionManager,
          }),
      };
    },
    { providerID: providerID as never },
  );

  // 2. Tag every model request with its OpenCode RequestKind (`primary` | `compaction` | `generate` | `title`)
  //    and Session ID (plus fork source ID if forked).
  await ctx.session.hook(
    "model.request",
    async (event) => {
      event.headers[REQUEST_KIND_HEADER] = event.kind;
      event.headers[SESSION_ID_HEADER] = event.sessionID;
      if (event.kind !== "primary") return;
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
      const forkSessionId = (session as { fork?: { sessionID?: string } } | undefined)?.fork?.sessionID;
      if (forkSessionId) {
        event.headers[FORK_SESSION_HEADER] = forkSessionId;
      }
    },
    { providerID: providerID as never },
  );

  // 3. Disable OpenCode retries for structured non-retryable / quota / rate-limit / auth / abort errors
  //    (where Antigravity already handles backoff or retrying won't help), while allowing transient retries.
  await ctx.session.hook(
    "retry",
    (event) => {
      if (shouldDisableRetry(event.error)) {
        event.decision = { retry: false };
      }
    },
    { providerID: providerID as never },
  );

  // 5. Retire finished subagent processes immediately on idle; start idle timer for primary sessions.
  await ctx.session.hook("experimental.idle", async (event) => {
    if (event.background.length > 0) return;
    const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
    const parentID = (session as { parentID?: string } | undefined)?.parentID;
    if (parentID) {
      await sessions.retire(event.sessionID);
    } else {
      sessions.markIdle(event.sessionID);
    }
  });
}
