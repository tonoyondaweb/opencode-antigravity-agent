import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ConnectionInfo } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { probeProfile } from "./acp/probe.js";
import { type PluginConfig, type ProfileConfig, profileProviderId } from "./config.js";

type PluginContext = Plugin.Context;

export const METHOD_OAUTH_GOOGLE = "agy-oauth-google";
export const METHOD_EXTERNAL_VERTEX = "agy-vertex";

const MANAGED_PROFILES_ROOT = path.join(os.homedir(), ".opencode", "antigravity-profiles");

/**
 * Spawns unmodified `agy acp --login` inside an auto-managed isolated profile directory
 * (mirroring T3 Code's per-account isolation so users never enter a folder path).
 * Extracts the official Google OAuth URL from `agy` and pipes the user's authorization code
 * back into `agy` so `agy` itself completes the OAuth exchange and saves credentials.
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
  const active = await ctx.integration.connection.active(integrationID).catch(() => undefined);
  if (!active) return { profile: baseProfile };

  const credential = await ctx.integration.connection.resolve(active).catch(() => undefined);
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
      values?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      gcpProject?: unknown;
      gcpLocation?: unknown;
    };
    const src = ext.values ?? ext.metadata ?? ext;
    const gcpProject = typeof src.gcpProject === "string" && src.gcpProject.trim() ? src.gcpProject.trim() : baseProfile.gcpProject;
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

/**
 * Registers OpenCode Provider Settings integration methods so users can connect
 * multiple Google accounts directly from OpenCode (Rune) UI with zero folder-path setup:
 * - Sign in with Google (auto-creates an isolated profile dir per account, labels by email + optional custom label)
 * - Gemini API Key
 * - Gemini Enterprise / Vertex AI (ADC)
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
        id: METHOD_EXTERNAL_VERTEX,
        type: "external",
        label: "Gemini Enterprise / Vertex AI (ADC)",
        form: [
          {
            key: "gcpProject",
            type: "string",
            title: "Google Cloud Project ID",
            required: true,
          },
          {
            key: "gcpLocation",
            type: "string",
            title: "Location",
            default: "global",
            placeholder: "global",
          },
        ],
      },
    });
  });
}
