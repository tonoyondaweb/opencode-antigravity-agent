import fs from "node:fs/promises";
import path from "node:path";
import type { PluginConfig, ProfileConfig } from "../config.js";
import { profileDataRoot } from "../config.js";
import { ensureBridgeAgentFile } from "./agent-file.js";
import { AgyAcpClient } from "./client.js";
import type { AcpSessionUpdate } from "./types.js";

export interface ProbedModel {
  readonly id: string;
  readonly name: string;
  readonly efforts: readonly string[];
  readonly contextWindow: number;
}

export interface ProbeResult {
  readonly models: readonly ProbedModel[];
  readonly email?: string;
  readonly tier?: {
    readonly id: string;
    readonly name: string;
  };
  readonly supportsFork: boolean;
}

const DEFAULT_CONTEXT_WINDOW = 1_048_576;
const EMAIL_RE = /\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/;

/**
 * Reads the newest ACP log file written by `agy acp` in this profile's data directory
 * to extract the authenticated Google account email (without touching OAuth tokens).
 */
async function readEmailFromAcpLogs(profile: ProfileConfig): Promise<string | undefined> {
  const logDir = path.join(profileDataRoot(profile), "log");
  let entries: string[];
  try {
    entries = await fs.readdir(logDir);
  } catch {
    return undefined;
  }

  const acpLogs = entries.filter((f) => f.startsWith("acp-") && f.endsWith(".log")).sort().reverse();
  for (const file of acpLogs.slice(0, 3)) {
    try {
      const content = await fs.readFile(path.join(logDir, file), "utf8");
      const match = content.match(EMAIL_RE);
      if (match) return match[0];
    } catch {
      // Ignore unreadable log file
    }
  }
  return undefined;
}

export async function probeProfile(config: PluginConfig, profile: ProfileConfig, cwd: string): Promise<ProbeResult> {
  await ensureBridgeAgentFile(config.agentName, profile, {
    excludeDefaultComponents: config.excludeDefaultComponents,
  });

  let reportedContextWindow = DEFAULT_CONTEXT_WINDOW;
  const client = await AgyAcpClient.start({
    config,
    profile,
    cwd,
    onUpdate: (_sessionId: string, update: AcpSessionUpdate) => {
      if (update.sessionUpdate === "usage_update" && typeof update.size === "number" && update.size > 0) {
        reportedContextWindow = update.size;
      }
    },
  });

  try {
    const session = await client.newSession({ cwd, mcpServers: [] });
    const modelOption = session.configOptions?.find((o) => o.id === "model" || o.category === "model");
    const thoughtOption = session.configOptions?.find(
      (o) => o.id === "thought_level" || o.category === "thought_level",
    );
    const efforts = (thoughtOption?.options ?? []).map((o) => o.value);

    const models: ProbedModel[] = [];
    if (modelOption?.options && modelOption.options.length > 0) {
      for (const opt of modelOption.options) {
        models.push({
          id: opt.value,
          name: opt.name,
          efforts,
          contextWindow: reportedContextWindow,
        });
      }
    } else if (session.models?.availableModels) {
      for (const m of session.models.availableModels) {
        models.push({
          id: m.modelId,
          name: m.name,
          efforts: [],
          contextWindow: reportedContextWindow,
        });
      }
    }

    await client.closeSession(session.sessionId);
    const email = await readEmailFromAcpLogs(profile);

    return {
      models,
      email,
      tier: session._meta?.antigravity?.tier
        ? { id: session._meta.antigravity.tier.id, name: session._meta.antigravity.tier.name }
        : undefined,
      supportsFork: client.supportsFork,
    };
  } finally {
    client.close();
  }
}
