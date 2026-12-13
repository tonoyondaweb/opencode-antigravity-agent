import fs from "node:fs/promises";
import path from "node:path";
import type { PluginConfig, ProfileConfig } from "../config.js";
import { profileDataRoot } from "../config.js";
import { ensureBridgeAgentFile } from "./agent-file.js";
import { AgyAcpClient } from "./client.js";
import type { AcpSessionResult, AcpSessionUpdate } from "./types.js";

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
const ORCHESTRATOR_MODEL_RE = /orchestrator/i;
const CANONICAL_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function isOrchestratorModelId(modelId: string): boolean {
  return ORCHESTRATOR_MODEL_RE.test(modelId);
}

function sortEfforts(efforts: Iterable<string>): string[] {
  const unique = [...new Set(efforts)];
  return unique.sort((a, b) => {
    const ia = CANONICAL_EFFORT_ORDER.indexOf(a.toLowerCase() as (typeof CANONICAL_EFFORT_ORDER)[number]);
    const ib = CANONICAL_EFFORT_ORDER.indexOf(b.toLowerCase() as (typeof CANONICAL_EFFORT_ORDER)[number]);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

/**
 * Parses probed Antigravity models and accurate per-model `thought_level` efforts from
 * `session/new`. Uses `session.models.availableModels` when present so models with narrower
 * effort sets (e.g. `gemini-4-carbon` or `claude-*-5-5` without `xhigh`, or models with
 * no thinking variants) never inherit another model's `thought_level` list.
 * Filters out Antigravity's built-in `orchestrator` meta-models unless explicitly opted in.
 */
export function parseProbedModels(
  session: AcpSessionResult,
  reportedContextWindow: number,
  options?: { readonly includeOrchestratorModels?: boolean },
): ProbedModel[] {
  const includeOrchestrator = options?.includeOrchestratorModels === true;
  const modelOption = session.configOptions?.find((o) => o.id === "model" || o.category === "model");
  const thoughtOption = session.configOptions?.find(
    (o) => o.id === "thought_level" || o.category === "thought_level",
  );
  const fallbackEfforts = (thoughtOption?.options ?? []).map((o) => o.value);
  const availableModels = session.models?.availableModels ?? [];

  const models: ProbedModel[] = [];
  if (modelOption?.options && modelOption.options.length > 0) {
    const baseIds = new Set(modelOption.options.map((o) => o.value));
    for (const opt of modelOption.options) {
      if (!includeOrchestrator && isOrchestratorModelId(opt.value)) {
        continue;
      }

      let efforts: string[];
      if (availableModels.length > 0) {
        const prefix = `${opt.value}-`;
        const matchedEfforts: string[] = [];
        let sawExactModel = false;
        for (const m of availableModels) {
          if (m.modelId === opt.value) {
            sawExactModel = true;
            continue;
          }
          if (m.modelId.startsWith(prefix) && !baseIds.has(m.modelId)) {
            const suffix = m.modelId.slice(prefix.length);
            if (suffix.length > 0 && !suffix.includes("-")) {
              matchedEfforts.push(suffix);
            }
          }
        }
        efforts =
          matchedEfforts.length > 0
            ? sortEfforts(matchedEfforts)
            : sawExactModel
              ? []
              : fallbackEfforts;
      } else {
        efforts = fallbackEfforts;
      }

      models.push({
        id: opt.value,
        name: opt.name,
        efforts,
        contextWindow: reportedContextWindow,
      });
    }
  } else if (availableModels.length > 0) {
    for (const m of availableModels) {
      if (!includeOrchestrator && isOrchestratorModelId(m.modelId)) {
        continue;
      }
      models.push({
        id: m.modelId,
        name: m.name,
        efforts: [],
        contextWindow: reportedContextWindow,
      });
    }
  }

  return models;
}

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
    const models = parseProbedModels(session, reportedContextWindow, {
      includeOrchestratorModels: config.includeOrchestratorModels,
    });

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
