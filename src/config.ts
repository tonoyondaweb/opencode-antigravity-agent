import os from "node:os";
import path from "node:path";

export type AuthMode = "oauth-personal" | "gemini-api-key" | "agent-platform";

export interface TitleModelConfig {
  /**
   * Antigravity provider ID (e.g. `"antigravity-agent"` or `"antigravity-agent:business"`).
   * Defaults to the active profile's provider ID when configured as a bare model ID.
   */
  readonly providerID: string;
  /** Antigravity model ID (e.g. `"gemini-3-flash"`). */
  readonly id: string;
  /** Optional thought level / effort variant (e.g. `"minimal"`, `"low"`). */
  readonly effort?: string;
}

export interface ProfileConfig {
  /** Unique profile ID (e.g. "default", "personal", "work", "api-key"). */
  readonly id: string;
  /** Human-friendly display name shown in OpenCode. */
  readonly name: string;
  /** Short account label shown on model names in the composer (e.g. "Business", "Personal"). */
  readonly label?: string;
  /** Authentication method for this profile. */
  readonly authMode: AuthMode;
  /**
   * Isolated Gemini config directory passed via `--gemini-dir`.
   * Mirrors T3 Code / multi-profile isolation without touching OAuth tokens directly.
   */
  readonly geminiDir?: string;
  /**
   * Isolated app data subdirectory passed via `--app-data-dir` (default: "antigravity-acp").
   */
  readonly appDataDir?: string;
  /** Optional Gemini API key (only used when authMode === "gemini-api-key"). */
  readonly geminiApiKey?: string;
  /** Optional Google Cloud project/location (only used when authMode === "agent-platform"). */
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  /**
   * Optional per-profile override for OpenCode session cache warming.
   * Defaults to `PluginConfig.allowCacheWarming` (`false`, strictly enforced disabled).
   */
  readonly allowCacheWarming?: boolean;
  /**
   * Optional per-profile Antigravity model (`"modelID"`, `"modelID#effort"`, or
   * `"antigravity-agent[:profile]/modelID[#effort]"`) used for session title generation when
   * OpenCode's `agents.title.model` is not set. Non-Antigravity providers are ignored, and
   * failures fall back to the session's active Antigravity model automatically.
   */
  readonly titleModel?: string;
}

export interface PluginConfig {
  /** Path to the unmodified `agy` binary (defaults to `agy` on PATH or `~/.local/bin/agy`). */
  readonly agyPath: string;
  /** Custom agent name passed to `agy acp --agent <name>` to route workspace tools through MCP. */
  readonly agentName: string;
  /**
   * Whether to set `excludeDefaultComponents: true` in the custom agent file.
   * Defaults to `false` so Antigravity keeps its default prompt components while routing tools via MCP.
   */
  readonly excludeDefaultComponents: boolean;
  /**
   * Whether to mark `opencode` MCP tools as eager (`_meta["antigravity/alwaysLoad"]: true`)
   * up to a safe schema byte budget so `agy acp` declares them directly as top-level tools
   * with full parameter schemas instead of wrapping them behind lazy `call_mcp_tool`.
   * Defaults to `true`.
   */
  readonly eagerMcpTools: boolean;
  /**
   * Whether to include Antigravity's built-in `orchestrator` meta-models in the probed catalog.
   * Defaults to `false` so OpenCode owns multi-model orchestration cleanly.
   */
  readonly includeOrchestratorModels: boolean;
  /**
   * Whether to pass `--process-per-session` and spawn an isolated `agy acp` subprocess per session.
   * Defaults to `false` (multiplexes sessions on a single shared `agy acp` process per profile).
   */
  readonly processPerSession: boolean;
  /** Whether to disable telemetry on `agy acp` (`--disable-telemetry`). */
  readonly disableTelemetry: boolean;
  /**
   * Idle timeout in ms before retiring an unused `agy acp` worker process (default: 30 min).
   * Evicted sessions are persisted and reattached via `session/resume` on the next turn.
   * Set to 0 to disable time-based idle eviction.
   */
  readonly idleTimeoutMs: number;
  /**
   * Maximum number of live resident `agy acp` sessions kept in memory per profile (LRU cap,
   * default: 6). Oldest idle sessions beyond this cap are evicted and later resumed via
   * `session/resume`. Set to 0 for unlimited.
   */
  readonly maxResidentSessions: number;
  /**
   * Safety margin subtracted from Antigravity's reported context window when advertising
   * `limit.context` to OpenCode, guaranteeing OpenCode compacts before AGY's internal
   * auto-compaction can fire.
   */
  readonly compactionHeadroomTokens: number;
  /**
   * Maximum characters for a single MCP text tool result returned to `agy acp` before
   * saving overflow to a temp file with a head preview (prevents Antigravity from hijacking
   * large MCP outputs into its own brain directory). Set to 0 to disable.
   */
  readonly maxMcpToolOutputChars: number;
  /**
   * Short window (ms) to batch concurrent parallel MCP tool calls emitted in the same
   * model turn before yielding `tool-calls` back to OpenCode.
   */
  readonly toolCallBatchMs: number;
  /**
   * Whether to allow OpenCode's session cache warming (`warming` / `settings.cache.warming`)
   * for Antigravity profiles. Defaults to `false` (strictly enforced disabled) to avoid sending
   * periodic synthetic keep-alive pings to Google Antigravity.
   */
  readonly allowCacheWarming: boolean;
  /**
   * Optional Antigravity model (`"modelID"`, `"modelID#effort"`, or
   * `"antigravity-agent[:profile]/modelID[#effort]"`) used for session title generation when
   * OpenCode's `agents.title.model` is unset (e.g. `"gemini-3-flash#minimal"`).
   * Only Antigravity-provided models are accepted; falls back to the session's active model if unset or failing.
   */
  readonly titleModel?: string;
  /**
   * Optional custom display labels keyed by Google account email (e.g. `{ "me@gmail.com": "Personal Ultra" }`).
   */
  readonly accountLabels: Readonly<Record<string, string>>;
  /** Configured Antigravity account/auth profiles. */
  readonly profiles: readonly ProfileConfig[];
}

export const DEFAULT_AGENT_NAME = "opencode-bridge";
export const PROVIDER_ID = "antigravity-agent";
export const PROVIDER_PACKAGE = "@opencode/antigravity-agent";

function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return path.resolve(input);
}

export function resolvePluginConfig(raw?: Readonly<Record<string, unknown>>): PluginConfig {
  const agyPath =
    typeof raw?.agyPath === "string" && raw.agyPath.trim().length > 0
      ? expandHome(raw.agyPath.trim())
      : process.env.OPENCODE_AGY_PATH?.trim() || path.join(os.homedir(), ".local", "bin", "agy");

  const agentName =
    typeof raw?.agentName === "string" && raw.agentName.trim().length > 0
      ? raw.agentName.trim()
      : DEFAULT_AGENT_NAME;

  const excludeDefaultComponents = raw?.excludeDefaultComponents === true;
  const eagerMcpTools = raw?.eagerMcpTools !== false;
  const includeOrchestratorModels = raw?.includeOrchestratorModels === true;
  const processPerSession = raw?.processPerSession === true;
  const disableTelemetry = raw?.disableTelemetry === true;
  const idleTimeoutMs =
    typeof raw?.idleTimeoutMs === "number" && raw.idleTimeoutMs >= 0 ? raw.idleTimeoutMs : 30 * 60_000;
  const maxResidentSessions =
    typeof raw?.maxResidentSessions === "number" && raw.maxResidentSessions >= 0
      ? Math.floor(raw.maxResidentSessions)
      : 6;
  const compactionHeadroomTokens =
    typeof raw?.compactionHeadroomTokens === "number" && raw.compactionHeadroomTokens >= 0
      ? raw.compactionHeadroomTokens
      : 64_000;
  const maxMcpToolOutputChars =
    typeof raw?.maxMcpToolOutputChars === "number" && raw.maxMcpToolOutputChars >= 0
      ? raw.maxMcpToolOutputChars
      : 9_600;
  const toolCallBatchMs =
    typeof raw?.toolCallBatchMs === "number" && raw.toolCallBatchMs >= 0
      ? raw.toolCallBatchMs
      : 20;
  const allowCacheWarming = raw?.allowCacheWarming === true;
  const titleModel = asNonEmptyString(raw?.titleModel);

  const rawProfiles = Array.isArray(raw?.profiles) ? raw.profiles : undefined;
  const profiles: ProfileConfig[] = rawProfiles
    ? rawProfiles
        .filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null && typeof (p as Record<string, unknown>).id === "string")
        .map((p) => {
          const id = String(p.id);
          const authMode: AuthMode =
            p.authMode === "gemini-api-key" || p.authMode === "agent-platform" ? p.authMode : "oauth-personal";
          const name = typeof p.name === "string" ? p.name : id;
          const explicitLabel = typeof p.label === "string" && p.label.trim().length > 0 ? p.label.trim() : undefined;
          const parenMatch = name.match(/\(([^)]+)\)\s*$/);
          const inferredLabel = explicitLabel ?? (parenMatch ? parenMatch[1]?.trim() : undefined);
          return {
            id,
            name,
            label: inferredLabel,
            authMode,
            geminiDir: typeof p.geminiDir === "string" ? expandHome(p.geminiDir) : undefined,
            appDataDir: typeof p.appDataDir === "string" ? p.appDataDir : undefined,
            geminiApiKey: typeof p.geminiApiKey === "string" ? p.geminiApiKey : undefined,
            gcpProject: typeof p.gcpProject === "string" ? p.gcpProject : undefined,
            gcpLocation: typeof p.gcpLocation === "string" ? p.gcpLocation : undefined,
            ...(typeof p.allowCacheWarming === "boolean" ? { allowCacheWarming: p.allowCacheWarming } : {}),
            ...(asNonEmptyString(p.titleModel) ? { titleModel: asNonEmptyString(p.titleModel) } : {}),
          };
        })
    : [
        {
          id: "default",
          name: "Antigravity",
          authMode: "oauth-personal",
        },
      ];

  const rawLabels = raw?.accountLabels;
  const accountLabels: Record<string, string> = {};
  if (rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)) {
    for (const [k, v] of Object.entries(rawLabels as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim().length > 0) {
        accountLabels[k.toLowerCase()] = v.trim();
      }
    }
  }

  return {
    agyPath,
    agentName,
    excludeDefaultComponents,
    eagerMcpTools,
    includeOrchestratorModels,
    processPerSession,
    disableTelemetry,
    idleTimeoutMs,
    maxResidentSessions,
    compactionHeadroomTokens,
    maxMcpToolOutputChars,
    toolCallBatchMs,
    allowCacheWarming,
    ...(titleModel ? { titleModel } : {}),
    accountLabels,
    profiles: profiles.length > 0 ? profiles : [{ id: "default", name: "Antigravity", authMode: "oauth-personal" }],
  };
}

export function isCacheWarmingAllowed(config: PluginConfig, profile: ProfileConfig): boolean {
  return profile.allowCacheWarming ?? config.allowCacheWarming;
}

/** Returns true when `providerID` belongs to this Antigravity plugin (`"antigravity-agent"` or `"antigravity-agent:<profile>"`). */
export function isAntigravityProviderId(providerID: string): boolean {
  return (
    providerID === PROVIDER_ID ||
    (providerID.startsWith(`${PROVIDER_ID}:`) && providerID.length > PROVIDER_ID.length + 1)
  );
}

/**
 * Parses an Antigravity-only title model reference:
 * - Bare model ID: `"gemini-3-flash"` or `"gemini-3-flash#minimal"` (uses `defaultProviderID`)
 * - Provider-qualified Antigravity ref: `"antigravity-agent/gemini-3-flash"` or
 *   `"antigravity-agent:business/gemini-3-flash#low"`
 *
 * Non-Antigravity provider IDs and malformed strings return `undefined`.
 */
export function parseAntigravityTitleModel(
  raw?: string,
  defaultProviderID: string = PROVIDER_ID,
): TitleModelConfig | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  let providerID = defaultProviderID;
  let rest = trimmed;

  const slashIdx = trimmed.indexOf("/");
  if (slashIdx >= 0) {
    if (slashIdx === 0 || slashIdx >= trimmed.length - 1) return undefined;
    providerID = trimmed.slice(0, slashIdx).trim();
    rest = trimmed.slice(slashIdx + 1).trim();
    if (!rest || rest.includes("/")) return undefined;
  }

  if (!isAntigravityProviderId(providerID)) return undefined;

  const hashIdx = rest.indexOf("#");
  if (hashIdx >= 0) {
    const id = rest.slice(0, hashIdx).trim();
    const effort = rest.slice(hashIdx + 1).trim();
    if (!id) return undefined;
    return effort ? { providerID, id, effort } : { providerID, id };
  }

  return { providerID, id: rest };
}

export function resolveTitleModel(config: PluginConfig, profile: ProfileConfig): TitleModelConfig | undefined {
  return parseAntigravityTitleModel(profile.titleModel ?? config.titleModel, profileProviderId(profile));
}

export function profileProviderId(profile: ProfileConfig): string {
  return profile.id === "default" ? PROVIDER_ID : `${PROVIDER_ID}:${profile.id}`;
}

export function profileDataRoot(profile: ProfileConfig): string {
  const geminiDir = profile.geminiDir ?? path.join(os.homedir(), ".gemini");
  const appDataDir = profile.appDataDir ?? "antigravity-cli";
  return path.join(geminiDir, appDataDir);
}

/**
 * Returns true when a profile was explicitly configured with credential/location fields
 * in `opencode.json` (e.g. `geminiDir`, `geminiApiKey`, or `gcpProject`), as opposed to
 * a blank fresh-install default profile.
 */
export function hasExplicitProfileConfig(profile: ProfileConfig): boolean {
  return Boolean(
    (profile.geminiDir && profile.geminiDir.trim().length > 0) ||
      (profile.geminiApiKey && profile.geminiApiKey.trim().length > 0) ||
      (profile.gcpProject && profile.gcpProject.trim().length > 0),
  );
}

export interface ProviderRuntimeOverrides {
  readonly agyPath?: string;
  readonly agentName?: string;
  readonly excludeDefaultComponents?: boolean;
  readonly eagerMcpTools?: boolean;
  readonly includeOrchestratorModels?: boolean;
  readonly processPerSession?: boolean;
  readonly disableTelemetry?: boolean;
  readonly authMode?: AuthMode;
  readonly geminiDir?: string;
  readonly appDataDir?: string;
  readonly geminiApiKey?: string;
  readonly gcpProject?: string;
  readonly gcpLocation?: string;
  readonly titleModel?: string;
  readonly rpcTimeoutMs?: number;
  readonly env?: Readonly<Record<string, string>>;
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

/**
 * Extracts standard `providers.<id>` overrides passed by OpenCode in `aisdk.hook("sdk")`
 * (`event.options`, including nested `settings`).
 */
export function extractProviderRuntimeOverrides(
  options?: Readonly<Record<string, unknown>>,
): ProviderRuntimeOverrides | undefined {
  if (!options || typeof options !== "object") return undefined;
  const nestedSettings =
    options.settings && typeof options.settings === "object" && !Array.isArray(options.settings)
      ? (options.settings as Record<string, unknown>)
      : undefined;
  const merged: Record<string, unknown> = { ...(nestedSettings ?? {}), ...options };

  const agyPathRaw = asNonEmptyString(merged.agyPath);
  const agentName = asNonEmptyString(merged.agentName);
  const excludeDefaultComponents =
    typeof merged.excludeDefaultComponents === "boolean" ? merged.excludeDefaultComponents : undefined;
  const eagerMcpTools =
    typeof merged.eagerMcpTools === "boolean" ? merged.eagerMcpTools : undefined;
  const includeOrchestratorModels =
    typeof merged.includeOrchestratorModels === "boolean" ? merged.includeOrchestratorModels : undefined;
  const processPerSession =
    typeof merged.processPerSession === "boolean" ? merged.processPerSession : undefined;
  const disableTelemetry = typeof merged.disableTelemetry === "boolean" ? merged.disableTelemetry : undefined;
  const rawAuthMode = merged.authMode;
  const authMode: AuthMode | undefined =
    rawAuthMode === "oauth-personal" || rawAuthMode === "gemini-api-key" || rawAuthMode === "agent-platform"
      ? rawAuthMode
      : undefined;

  const geminiDirRaw = asNonEmptyString(merged.geminiDir) ?? asNonEmptyString(merged.configDir);
  const appDataDir = asNonEmptyString(merged.appDataDir);
  const geminiApiKey = asNonEmptyString(merged.geminiApiKey) ?? asNonEmptyString(merged.apiKey);
  const gcpProject = asNonEmptyString(merged.gcpProject) ?? asNonEmptyString(merged.project);
  const gcpLocation = asNonEmptyString(merged.gcpLocation) ?? asNonEmptyString(merged.location);
  const titleModel = asNonEmptyString(merged.titleModel);

  const timeoutCandidate = merged.rpcTimeoutMs ?? merged.timeout;
  const rpcTimeoutMs =
    typeof timeoutCandidate === "number" && Number.isFinite(timeoutCandidate) && timeoutCandidate > 0
      ? Math.round(timeoutCandidate)
      : undefined;

  let env: Record<string, string> | undefined;
  if (merged.env && typeof merged.env === "object" && !Array.isArray(merged.env)) {
    const entries = Object.entries(merged.env as Record<string, unknown>).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    );
    if (entries.length > 0) {
      env = Object.fromEntries(entries);
    }
  }

  const result: ProviderRuntimeOverrides = {
    ...(agyPathRaw ? { agyPath: expandHome(agyPathRaw) } : {}),
    ...(agentName ? { agentName } : {}),
    ...(excludeDefaultComponents !== undefined ? { excludeDefaultComponents } : {}),
    ...(eagerMcpTools !== undefined ? { eagerMcpTools } : {}),
    ...(includeOrchestratorModels !== undefined ? { includeOrchestratorModels } : {}),
    ...(processPerSession !== undefined ? { processPerSession } : {}),
    ...(disableTelemetry !== undefined ? { disableTelemetry } : {}),
    ...(authMode ? { authMode } : {}),
    ...(geminiDirRaw ? { geminiDir: expandHome(geminiDirRaw) } : {}),
    ...(appDataDir ? { appDataDir } : {}),
    ...(geminiApiKey ? { geminiApiKey } : {}),
    ...(gcpProject ? { gcpProject } : {}),
    ...(gcpLocation ? { gcpLocation } : {}),
    ...(titleModel ? { titleModel } : {}),
    ...(rpcTimeoutMs !== undefined ? { rpcTimeoutMs } : {}),
    ...(env ? { env } : {}),
  };

  return Object.keys(result).length > 0 ? result : undefined;
}

export function applyRuntimeOverrides(
  config: PluginConfig,
  profile: ProfileConfig,
  overrides?: ProviderRuntimeOverrides,
): {
  readonly config: PluginConfig;
  readonly profile: ProfileConfig;
  readonly rpcTimeoutMs?: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
} {
  if (!overrides) {
    return { config, profile };
  }

  const nextConfig: PluginConfig = {
    ...config,
    ...(overrides.agyPath ? { agyPath: overrides.agyPath } : {}),
    ...(overrides.agentName ? { agentName: overrides.agentName } : {}),
    ...(overrides.excludeDefaultComponents !== undefined
      ? { excludeDefaultComponents: overrides.excludeDefaultComponents }
      : {}),
    ...(overrides.eagerMcpTools !== undefined ? { eagerMcpTools: overrides.eagerMcpTools } : {}),
    ...(overrides.includeOrchestratorModels !== undefined
      ? { includeOrchestratorModels: overrides.includeOrchestratorModels }
      : {}),
    ...(overrides.processPerSession !== undefined ? { processPerSession: overrides.processPerSession } : {}),
    ...(overrides.disableTelemetry !== undefined ? { disableTelemetry: overrides.disableTelemetry } : {}),
  };

  const inferredAuthMode: AuthMode =
    overrides.authMode ??
    (overrides.geminiApiKey
      ? "gemini-api-key"
      : overrides.gcpProject
        ? "agent-platform"
        : profile.authMode);

  const nextProfile: ProfileConfig = {
    ...profile,
    authMode: inferredAuthMode,
    ...(overrides.geminiDir ? { geminiDir: overrides.geminiDir } : {}),
    ...(overrides.appDataDir ? { appDataDir: overrides.appDataDir } : {}),
    ...(overrides.geminiApiKey ? { geminiApiKey: overrides.geminiApiKey } : {}),
    ...(overrides.gcpProject ? { gcpProject: overrides.gcpProject } : {}),
    ...(overrides.gcpLocation ? { gcpLocation: overrides.gcpLocation } : {}),
  };

  return {
    config: nextConfig,
    profile: nextProfile,
    rpcTimeoutMs: overrides.rpcTimeoutMs,
    extraEnv: overrides.env,
  };
}
