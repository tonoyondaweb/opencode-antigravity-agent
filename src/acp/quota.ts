import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginConfig, ProfileConfig } from "../config.js";
import { profileProviderId } from "../config.js";

export interface QuotaBucket {
  readonly id: string;
  readonly name: string;
  readonly window: string;
  readonly remainingFraction: number;
  readonly remainingPercent: number;
  readonly resetTime?: string;
  readonly disabled: boolean;
  readonly description?: string;
}

export interface QuotaGroup {
  readonly name: string;
  readonly description?: string;
  readonly buckets: readonly QuotaBucket[];
}

export interface ProfileQuotaSnapshot {
  readonly profileId: string;
  readonly providerId: string;
  readonly profileName: string;
  readonly accountScope: string;
  readonly authMode: ProfileConfig["authMode"];
  readonly status: "ok" | "unsupported" | "error";
  readonly fetchedAt: number;
  readonly description?: string;
  readonly groups: readonly QuotaGroup[];
  readonly error?: string;
}

interface RawAgyUsageOutput {
  readonly status?: string;
  readonly command?: {
    readonly name?: string;
    readonly data?: {
      readonly description?: string;
      readonly groups?: readonly {
        readonly name?: string;
        readonly description?: string;
        readonly buckets?: readonly {
          readonly id?: string;
          readonly name?: string;
          readonly window?: string;
          readonly remaining_fraction?: number;
          readonly reset_time?: string;
          readonly disabled?: boolean;
          readonly description?: string;
        }[];
      }[];
    };
  };
}

export function quotaAccountScope(profile: ProfileConfig): string {
  const geminiDir = profile.geminiDir ?? path.join(os.homedir(), ".gemini");
  const appDataDir = profile.appDataDir ?? "antigravity-cli";
  return profile.authMode === "oauth-personal"
    ? `${geminiDir}:${appDataDir}`
    : `${profile.authMode}:${profile.gcpProject ?? profile.id}`;
}

export function parseAgyUsageJson(
  rawStdout: string,
  profile: ProfileConfig,
  fetchedAt = Date.now(),
): ProfileQuotaSnapshot {
  const providerId = profileProviderId(profile);
  const accountScope = quotaAccountScope(profile);

  const trimmed = rawStdout.trim();
  const jsonStart = trimmed.indexOf("{");
  const jsonEnd = trimmed.lastIndexOf("}");
  if (jsonStart < 0 || jsonEnd < jsonStart) {
    return {
      profileId: profile.id,
      providerId,
      profileName: profile.name,
      accountScope,
      authMode: profile.authMode,
      status: "error",
      fetchedAt,
      groups: [],
      error: trimmed || "Empty response from `agy usage --json`",
    };
  }

  let parsed: RawAgyUsageOutput & { error?: unknown; message?: unknown };
  try {
    parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as RawAgyUsageOutput & {
      error?: unknown;
      message?: unknown;
    };
  } catch (err) {
    return {
      profileId: profile.id,
      providerId,
      profileName: profile.name,
      accountScope,
      authMode: profile.authMode,
      status: "error",
      fetchedAt,
      groups: [],
      error: `Failed to parse agy usage JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (typeof parsed.status === "string" && !["ok", "success"].includes(parsed.status.toLowerCase())) {
    const errMsg =
      typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed.message === "string"
          ? parsed.message
          : `agy usage returned status="${parsed.status}"`;
    return {
      profileId: profile.id,
      providerId,
      profileName: profile.name,
      accountScope,
      authMode: profile.authMode,
      status: "error",
      fetchedAt,
      groups: [],
      error: errMsg,
    };
  }

  const data = parsed.command?.data;
  const groups: QuotaGroup[] = (data?.groups ?? []).map((g) => {
    const buckets: QuotaBucket[] = (g.buckets ?? []).map((b) => {
      const frac = typeof b.remaining_fraction === "number" ? Math.max(0, Math.min(1, b.remaining_fraction)) : 0;
      return {
        id: b.id ?? "",
        name: b.name ?? b.window ?? "Limit",
        window: b.window ?? "unknown",
        remainingFraction: frac,
        remainingPercent: Math.round(frac * 100),
        ...(typeof b.reset_time === "string" && b.reset_time ? { resetTime: b.reset_time } : {}),
        disabled: b.disabled === true,
        ...(typeof b.description === "string" ? { description: b.description } : {}),
      };
    });
    return {
      name: g.name ?? "Unknown Group",
      ...(typeof g.description === "string" ? { description: g.description } : {}),
      buckets,
    };
  });

  return {
    profileId: profile.id,
    providerId,
    profileName: profile.name,
    accountScope,
    authMode: profile.authMode,
    status: "ok",
    fetchedAt,
    ...(typeof data?.description === "string" ? { description: data.description } : {}),
    groups,
  };
}

/**
 * Fetches live account quota via unmodified `agy usage --json` inside an isolated
 * temporary HOME symlinked to this profile's `geminiDir` + `appDataDir`, guaranteeing
 * strict per-account isolation without reading or touching OAuth tokens directly.
 */
export async function fetchProfileQuota(
  config: PluginConfig,
  profile: ProfileConfig,
  timeoutMs = 15_000,
): Promise<ProfileQuotaSnapshot> {
  const providerId = profileProviderId(profile);
  const accountScope = quotaAccountScope(profile);
  const fetchedAt = Date.now();

  if (profile.authMode !== "oauth-personal") {
    return {
      profileId: profile.id,
      providerId,
      profileName: profile.name,
      accountScope,
      authMode: profile.authMode,
      status: "unsupported",
      fetchedAt,
      groups: [],
      error: `Quota tracking is only available for OAuth Antigravity accounts (authMode=${profile.authMode}).`,
    };
  }

  const geminiRoot = profile.geminiDir ?? path.join(os.homedir(), ".gemini");
  const appDataDir = profile.appDataDir ?? "antigravity-cli";
  const sourceAppData = path.join(geminiRoot, appDataDir);
  const sourceConfig = path.join(geminiRoot, "config");

  const tmpHome = path.join(os.tmpdir(), "opencode", `agy-usage-${crypto.randomUUID().slice(0, 8)}`);
  const tmpGemini = path.join(tmpHome, ".gemini");

  try {
    await fs.mkdir(tmpGemini, { recursive: true });
    await fs.symlink(sourceAppData, path.join(tmpGemini, "antigravity-cli"));
    await fs.symlink(sourceConfig, path.join(tmpGemini, "config")).catch(() => undefined);

    const output = await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome };
      delete env.XDG_CONFIG_HOME;
      delete env.XDG_DATA_HOME;
      delete env.XDG_STATE_HOME;
      delete env.XDG_CACHE_HOME;
      delete env.GEMINI_API_KEY;
      delete env.GOOGLE_CLOUD_PROJECT;
      delete env.GOOGLE_CLOUD_LOCATION;

      const proc = spawn(config.agyPath, ["usage", "--json"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          proc.kill("SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        const killTimer = setTimeout(() => {
          if (proc.exitCode === null && !proc.killed) {
            try {
              proc.kill("SIGKILL");
            } catch {
              // Ignore.
            }
          }
        }, 1_000);
        killTimer.unref();
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for agy usage --json`));
      }, timeoutMs);

      proc.stdout.on("data", (c: Buffer) => {
        stdout += c.toString("utf8");
      });
      proc.stderr.on("data", (c: Buffer) => {
        stderr += c.toString("utf8");
      });

      proc.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });

      // Use "close" rather than "exit" so all buffered stdout/stderr chunks flush before resolving.
      proc.once("close", (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode });
      });
    });

    if (output.exitCode !== 0 && !output.stdout.includes("{")) {
      return {
        profileId: profile.id,
        providerId,
        profileName: profile.name,
        accountScope,
        authMode: profile.authMode,
        status: "error",
        fetchedAt,
        groups: [],
        error: (output.stderr || output.stdout).trim() || `agy usage exited with code ${output.exitCode}`,
      };
    }

    return parseAgyUsageJson(output.stdout, profile, fetchedAt);
  } catch (err) {
    return {
      profileId: profile.id,
      providerId,
      profileName: profile.name,
      accountScope,
      authMode: profile.authMode,
      status: "error",
      fetchedAt,
      groups: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await fs.rm(tmpHome, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function formatQuotaSnapshot(snapshot: ProfileQuotaSnapshot): string {
  const header = `### ${snapshot.profileName} (\`${snapshot.providerId}\`)`;
  if (snapshot.status !== "ok") {
    return `${header}\n- Status: ${snapshot.status}${snapshot.error ? ` — ${snapshot.error}` : ""}`;
  }
  if (snapshot.groups.length === 0) {
    return `${header}\n- No quota groups reported.`;
  }

  const lines = [
    header,
    "| Model Group | Window | Remaining | Resets |",
    "|---|---|---|---|",
  ];
  for (const group of snapshot.groups) {
    for (const bucket of group.buckets) {
      const remaining = bucket.disabled ? "disabled" : `${bucket.remainingPercent}%`;
      const reset = bucket.resetTime ?? "—";
      lines.push(`| ${group.name} | ${bucket.name} | ${remaining} | ${reset} |`);
    }
  }
  return lines.join("\n");
}

export function formatQuotaReport(snapshots: readonly ProfileQuotaSnapshot[]): string {
  if (snapshots.length === 0) return "No Antigravity profiles configured.";
  return snapshots.map(formatQuotaSnapshot).join("\n\n");
}
