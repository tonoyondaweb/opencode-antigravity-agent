import type { Plugin } from "@opencode/plugin";
import { type ProfileConfig, profileProviderId, PROVIDER_PACKAGE } from "./config.js";
import { AntigravityLanguageModel } from "./language-model/model.js";
import {
  FORK_SESSION_HEADER,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
} from "./language-model/request-kind.js";
import type { SessionManager } from "./sessions.js";

type PluginContext = Plugin.Context;

export async function registerProfileHooks(
  ctx: PluginContext,
  profile: ProfileConfig,
  sessions: SessionManager,
): Promise<void> {
  const providerID = profileProviderId(profile);

  // 1. Supply our LanguageModelV3 adapter for this Antigravity profile.
  await ctx.aisdk.hook(
    "sdk",
    (event) => {
      if (event.package !== PROVIDER_PACKAGE) return;
      if (event.model.providerID !== providerID) return;
      event.sdk = {
        languageModel: (modelID: string) => new AntigravityLanguageModel(providerID, modelID, sessions),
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

  // 3. Disable OpenCode retries for quota/rate-limit/auth/abort errors (where Antigravity already
  //    handles backoff or retrying won't help), while allowing OpenCode to retry transient errors.
  await ctx.session.hook(
    "retry",
    (event) => {
      const msg =
        typeof (event.error as { message?: unknown })?.message === "string"
          ? (event.error as { message: string }).message
          : JSON.stringify(event.error ?? "");
      if (/(quota|rate limit|not logged in|unauthorized|forbidden|aborted|cancelled)/i.test(msg)) {
        event.decision = { retry: false };
      }
    },
    { providerID: providerID as never },
  );

  // 4. Retire finished subagent processes immediately on idle; start idle timer for primary sessions.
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
