import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ConnectionInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { classifyAgyError } from "./acp/errors.js";
import { probeProfile } from "./acp/probe.js";
import {
  hasExplicitProfileConfig,
  type PluginConfig,
  type ProfileConfig,
  profileProviderId,
} from "./config.js";

type PluginContext = Plugin.Context;

export const METHOD_OAUTH_GOOGLE = "agy-oauth-google";
export const METHOD_EXTERNAL_VERTEX = "agy-vertex";
export const METHOD_CONFIGURED_PROFILE = "agy-configured";

export const ENV_API_KEY_NAMES = [
  "GEMINI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "GOOGLE_API_KEY",
] as const;

export const VERTEX_LOCATION_OPTIONS = [
  { value: "global", label: "global", description: "Multi-region global endpoint (recommended)" },
  { value: "us", label: "us", description: "United States multi-region" },
  { value: "eu", label: "eu", description: "European Union multi-region" },
  { value: "us-central1", label: "us-central1", description: "Iowa" },
  { value: "us-east5", label: "us-east5", description: "Columbus" },
  { value: "europe-west4", label: "europe-west4", description: "Netherlands" },
  { value: "asia-southeast1", label: "asia-southeast1", description: "Singapore" },
] as const;

export interface ConnectionNeedsAuthStatus {
  readonly status: "needs_auth";
  readonly message: string;
  readonly url?: string;
}

export const MANAGED_PROFILES_ROOT = path.join(os.homedir(), ".opencode", "antigravity-profiles");

/**
 * Checks whether `targetDir` is a plugin-managed isolated profile directory safe to delete on revoke:
 * - Must resolve strictly inside `managedRoot` (never equal to root or outside via `..`)
 * - Must NOT match any statically configured `profile.geminiDir` in `config.profiles`
 */
export function isSafeManagedProfileDir(
  targetDir: unknown,
  staticProfiles: readonly ProfileConfig[],
  managedRoot = MANAGED_PROFILES_ROOT,
): targetDir is string {
  if (typeof targetDir !== "string" || targetDir.trim().length === 0) return false;
  const root = path.resolve(managedRoot);
  const resolved = path.resolve(targetDir);
  if (resolved === root) return false;
  if (!resolved.startsWith(`${root}${path.sep}`)) return false;

  for (const p of staticProfiles) {
    if (p.geminiDir && path.resolve(p.geminiDir) === resolved) {
      return false;
    }
  }
  return true;
}

/**
 * Reports or clears a connection's runtime `needs_auth` status in OpenCode so Desktop
 * and TUI surface native "Sign in required" badges and banners.
 */
export async function reportConnectionStatus(
  ctx: PluginContext,
  integrationID: string,
  connection: ConnectionInfo | undefined,
  status: ConnectionNeedsAuthStatus | undefined,
): Promise<void> {
  if (!connection) return;
  const statusFn = ctx.integration?.connection?.status;
  if (typeof statusFn !== "function") return;
  try {
    await statusFn({
      integrationID,
      connection,
      status: status as never,
    });
  } catch {
    // Best-effort: host may have removed the connection concurrently.
  }
}

/**
 * Maps a probe or runtime failure to a native OpenCode `needs_auth` status message.
 */
export function buildNeedsAuthStatus(err: unknown, profile: ProfileConfig): ConnectionNeedsAuthStatus {
  const classified = classifyAgyError(err);
  if (classified.kind === "missing_binary") {
    return {
      status: "needs_auth",
      message: "Antigravity CLI (`agy`) was not found. Install it, then reconnect.",
      url: "https://antigravity.google",
    };
  }
  if (classified.kind === "auth") {
    const hint =
      profile.authMode === "gemini-api-key"
        ? "Your Gemini API key was rejected. Update the key or reconnect."
        : profile.authMode === "agent-platform"
          ? "Vertex AI authentication failed. Check Application Default Credentials (`gcloud auth application-default login`) and project permissions."
          : "Antigravity sign-in is required or has expired. Reconnect with Google.";
    return {
      status: "needs_auth",
      message: hint,
    };
  }
  return {
    status: "needs_auth",
    message: classified.message || "Failed to connect to Antigravity. Reconnect to verify credentials.",
  };
}

/**
 * Spawns unmodified `agy acp --login` inside an auto-managed isolated profile directory
 * (mirroring T3 Code's per-account isolation so users never enter a folder path).
 * Extracts the official Google OAuth URL from `agy` and pipes the user's authorization code
 * (or redirect URL, which `agy acp --login` natively accepts) back into `agy` so `agy` itself
 * completes the OAuth exchange and saves credentials.
 */
async function startAgyLoginFlow(
  agyPath: string,
  geminiDir: string,
  appDataDir: string,
): Promise<{
  readonly url: string;
  readonly submitCode: (code: string) => Promise<void>;
  readonly cancel: () => void;
}> {
  await fs.mkdir(geminiDir, { recursive: true });
  const args = [
    "acp",
    "--gemini-dir",
    geminiDir,
    "--app-data-dir",
    appDataDir,
    "--login",
  ];

  const proc = spawn(agyPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  });
  proc.stdin.on("error", () => {
    // Handled via proc error/close listeners.
  });

  const url = await new Promise<string>((resolve, reject) => {
    let buffer = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill();
      reject(new Error("Timed out waiting for `agy acp --login` to print the Google sign-in URL."));
    }, 15_000);

    const check = (chunk: Buffer) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      // Wait for trailing whitespace/newline so URLs split across stdout chunks aren't truncated.
      const match = buffer.match(/(https:\/\/accounts\.google\.com\/o\/oauth2\/auth\S+)\s/);
      if (match) {
        settled = true;
        clearTimeout(timer);
        resolve(match[1]!);
      }
    };

    proc.stdout.on("data", check);
    proc.stderr.on("data", check);

    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    proc.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`agy acp --login exited early (code ${code}): ${buffer.trim()}`));
    });
  });

  const submitCode = (code: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (proc.exitCode !== null || proc.killed) {
        reject(new Error("agy acp --login process already exited before code submission."));
        return;
      }

      let output = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        proc.kill();
        reject(new Error("Timed out waiting for `agy acp --login` to complete OAuth exchange."));
      }, 30_000);

      const onData = (chunk: Buffer) => {
        output += chunk.toString("utf8");
      };
      proc.stdout.on("data", onData);
      proc.stderr.on("data", onData);

      proc.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      proc.once("close", (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (exitCode === 0) {
          resolve();
        } else {
          reject(new Error(output.trim() || `agy acp --login failed with exit code ${exitCode}`));
        }
      });

      proc.stdin.write(`${code.trim()}\n`);
      proc.stdin.end();
    });

  return {
    url,
    submitCode,
    cancel: () => proc.kill(),
  };
}

export interface ActiveProfileResolution {
  readonly profile: ProfileConfig;
  readonly connection?: ConnectionInfo;
}

/**
 * Resolves the effective ProfileConfig + active ConnectionInfo for the currently active
 * OpenCode connection (so adding/switching accounts in OpenCode Rune Provider Settings
 * immediately isolates both credentials and model catalog per account).
 */
export async function resolveActiveProfileWithConnection(
  ctx: PluginContext,
  baseProfile: ProfileConfig,
): Promise<ActiveProfileResolution> {
  const integrationID = profileProviderId(baseProfile);
  const active = await ctx.integration?.connection?.active?.(integrationID).catch(() => undefined);
  if (!active) return { profile: baseProfile };

  if (active.type === "env") {
    const envName = active.name;
    const envKey = typeof envName === "string" ? process.env[envName]?.trim() : undefined;
    if (envKey) {
      return {
        profile: {
          ...baseProfile,
          authMode: "gemini-api-key",
          geminiApiKey: envKey,
        },
        connection: active,
      };
    }
    return { profile: baseProfile, connection: active };
  }

  const credential = await ctx.integration?.connection?.resolve?.(active).catch(() => undefined);
  if (!credential) return { profile: baseProfile, connection: active };

  if (credential.type === "key") {
    return {
      profile: {
        ...baseProfile,
        authMode: "gemini-api-key",
        geminiApiKey: credential.key,
      },
      connection: active,
    };
  }

  if (credential.type === "oauth") {
    const meta = (credential as { metadata?: Record<string, unknown> }).metadata;
    const geminiDir = typeof meta?.geminiDir === "string" ? meta.geminiDir : undefined;
    const appDataDir = typeof meta?.appDataDir === "string" ? meta.appDataDir : "antigravity-acp";
    if (geminiDir && geminiDir.startsWith(MANAGED_PROFILES_ROOT)) {
      return {
        profile: {
          ...baseProfile,
          authMode: "oauth-personal",
          geminiDir,
          appDataDir,
        },
        connection: active,
      };
    }
  }

  if ((credential as { type?: string }).type === "external") {
    const ext = credential as {
      methodID?: unknown;
      values?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      gcpProject?: unknown;
      gcpLocation?: unknown;
    };
    if (ext.methodID === METHOD_CONFIGURED_PROFILE) {
      return { profile: baseProfile, connection: active };
    }
    const src = ext.values ?? ext.metadata ?? ext;
    const gcpProject =
      typeof src.gcpProject === "string" && src.gcpProject.trim() ? src.gcpProject.trim() : baseProfile.gcpProject;
    const gcpLocation =
      typeof src.gcpLocation === "string" && src.gcpLocation.trim()
        ? src.gcpLocation.trim()
        : baseProfile.gcpLocation ?? "global";
    return {
      profile: {
        ...baseProfile,
        authMode: "agent-platform",
        gcpProject,
        gcpLocation,
      },
      connection: active,
    };
  }

  return { profile: baseProfile, connection: active };
}

export async function resolveActiveProfile(
  ctx: PluginContext,
  baseProfile: ProfileConfig,
): Promise<ProfileConfig> {
  return (await resolveActiveProfileWithConnection(ctx, baseProfile)).profile;
}

function configuredSyncStorageKey(profile: ProfileConfig): string {
  return `configured-conn-synced:${profile.id}:${profile.authMode}:${profile.geminiDir ?? ""}:${profile.gcpProject ?? ""}`;
}

const inFlightConfiguredSync = new Map<string, Promise<void>>();

/**
 * Ensures pre-configured `opencode.json` profiles (with explicit `geminiDir`, `geminiApiKey`,
 * or `gcpProject`) appear as real connected integrations across Desktop Settings, TUI `/connect`,
 * `/api/integration`, and `opencode auth list`. Runs at most once per profile config so if the
 * user explicitly disconnects it later, it is not recreated on restart, and deduplicates
 * concurrent multi-location startups so duplicate external credentials are never created.
 */
export async function ensureConfiguredProfileConnection(
  ctx: PluginContext,
  profile: ProfileConfig,
): Promise<void> {
  if (!hasExplicitProfileConfig(profile)) return;
  const integrationID = profileProviderId(profile);
  const connectExternal = ctx.integration?.connect?.external;
  if (typeof connectExternal !== "function") return;

  const syncKey = configuredSyncStorageKey(profile);
  const lockKey = `${integrationID}:${syncKey}`;

  const existingTask = inFlightConfiguredSync.get(lockKey);
  if (existingTask) {
    await existingTask;
    return;
  }

  const task = (async () => {
    const alreadySynced = await ctx.storage?.get?.(syncKey).catch(() => undefined);
    if (alreadySynced) return;

    const active = await ctx.integration?.connection?.active?.(integrationID).catch(() => undefined);
    if (active) {
      await ctx.storage?.set?.(syncKey, true).catch(() => undefined);
      return;
    }

    // Check whether another location or earlier startup already created a connection for this integration.
    const integrationInfo = await (
      ctx.integration as { get?: (input: { integrationID: string }) => Promise<{ connections?: readonly unknown[] } | undefined> }
    )?.get?.({ integrationID }).catch(() => undefined);
    if (Array.isArray(integrationInfo?.connections) && integrationInfo.connections.length > 0) {
      await ctx.storage?.set?.(syncKey, true).catch(() => undefined);
      return;
    }

    // Verify the pre-configured profile dir actually exists on disk before creating a connection.
    if (profile.geminiDir) {
      const exists = await fs
        .access(profile.geminiDir)
        .then(() => true)
        .catch(() => false);
      if (!exists) return;
    }

    const label =
      profile.label ??
      (profile.gcpProject ? `Vertex (${profile.gcpProject})` : profile.name);

    try {
      await connectExternal({
        integrationID: integrationID as never,
        methodID: METHOD_CONFIGURED_PROFILE as never,
        label,
      });
      await ctx.storage?.set?.(syncKey, true).catch(() => undefined);
    } catch {
      // Non-fatal: host may not support external connection auto-sync.
    }
  })().finally(() => {
    if (inFlightConfiguredSync.get(lockKey) === task) {
      inFlightConfiguredSync.delete(lockKey);
    }
  });

  inFlightConfiguredSync.set(lockKey, task);
  await task;
}

/**
 * Registers OpenCode Provider Settings integration methods so users can connect
 * multiple Google accounts directly from OpenCode (Rune) UI with zero folder-path setup:
 * - Sign in with Google (auto-creates an isolated profile dir per account, labels by email + optional custom label, cleans up on revoke)
 * - Gemini API Key + Environment variables (GEMINI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / GOOGLE_API_KEY)
 * - Gemini Enterprise / Vertex AI (ADC) with native region combobox
 * - Configured profile (when pre-configured in opencode.json)
 */
export async function registerProfileIntegration(
  ctx: PluginContext,
  config: PluginConfig,
  profile: ProfileConfig,
  onAuthenticated?: () => Promise<void>,
): Promise<void> {
  const integrationID = profileProviderId(profile);

  await ctx.integration.transform((editor) => {
    editor.update(integrationID, (integration) => {
      integration.name = profile.name;
    });

    editor.method.update({
      integrationID,
      method: {
        id: METHOD_OAUTH_GOOGLE,
        type: "oauth",
        label: "Sign in with Google",
      },
      authorize: async () => {
        const accountKey = crypto.randomUUID().slice(0, 8);
        const autoDir = path.join(MANAGED_PROFILES_ROOT, accountKey);
        const appDataDir = "antigravity-acp";

        const flow = await startAgyLoginFlow(config.agyPath, autoDir, appDataDir);
        return {
          url: flow.url,
          instructions:
            "Complete Google sign-in in your browser, then paste the authorization code (or full redirect URL) below.",
          mode: "code",
          callback: async (code) => {
            await flow.submitCode(code);

            // Probe the newly authenticated profile immediately to discover its email & tier
            // (and warm its isolated catalog before OpenCode activates this connection).
            const newProfile: ProfileConfig = {
              ...profile,
              authMode: "oauth-personal",
              geminiDir: autoDir,
              appDataDir,
            };
            const probed = await probeProfile(config, newProfile, ctx.location.directory).catch(() => undefined);

            if (onAuthenticated) {
              // Defer slightly so OpenCode commits & activates the new credential first.
              setTimeout(() => {
                void onAuthenticated().catch(() => undefined);
              }, 300);
            }

            // Marker credential only; real Google OAuth tokens stay inside `agy`'s isolated profile dir.
            return {
              type: "oauth",
              methodID: METHOD_OAUTH_GOOGLE,
              access: "agy-managed",
              refresh: "agy-managed",
              expires: Math.floor(Date.now() + 365 * 24 * 60 * 60 * 1000),
              metadata: {
                geminiDir: autoDir,
                appDataDir,
                ...(probed?.email ? { email: probed.email } : {}),
                ...(probed?.tier?.name ? { tier: probed.tier.name } : {}),
              },
            } as never;
          },
        };
      },
      revoke: async (credential) => {
        const meta = (credential as { metadata?: Record<string, unknown> }).metadata;
        const geminiDir = meta?.geminiDir;
        if (!isSafeManagedProfileDir(geminiDir, config.profiles)) return;
        await fs.rm(path.resolve(geminiDir), { recursive: true, force: true });
      },
      label: (credential) => {
        const meta = (credential as { metadata?: Record<string, unknown> }).metadata;
        const email = typeof meta?.email === "string" ? meta.email : undefined;
        const tier = typeof meta?.tier === "string" ? meta.tier : undefined;
        const dir = typeof meta?.geminiDir === "string" ? meta.geminiDir : undefined;

        if (email) {
          const custom = config.accountLabels[email.toLowerCase()];
          return custom ? `${custom} (${email})` : email;
        }
        if (tier) return tier;
        return dir ? `Google (${path.basename(dir)})` : "Google Account";
      },
    });

    editor.method.update({
      integrationID,
      method: {
        type: "key",
        label: "Gemini API Key",
      },
    });

    editor.method.update({
      integrationID,
      method: {
        type: "env",
        names: ENV_API_KEY_NAMES,
      },
    });

    editor.method.update({
      integrationID,
      method: {
        id: METHOD_EXTERNAL_VERTEX,
        type: "external",
        label: "Gemini Enterprise / Vertex AI (ADC)",
        form: [
          {
            key: "gcpProject",
            type: "string",
            title: "Google Cloud Project ID",
            description: "Google Cloud project ID with Vertex AI enabled (uses Application Default Credentials).",
            placeholder: "my-gcp-project",
            required: true,
          },
          {
            key: "gcpLocation",
            type: "string",
            title: "Location",
            description: "Vertex AI region or global endpoint.",
            default: "global",
            placeholder: "global",
            custom: true,
            options: [...VERTEX_LOCATION_OPTIONS],
          },
        ],
      },
    });

    if (hasExplicitProfileConfig(profile)) {
      editor.method.update({
        integrationID,
        method: {
          id: METHOD_CONFIGURED_PROFILE,
          type: "external",
          label: `Configured profile (${profile.label ?? profile.name})`,
        },
      });
    }
  });
}
