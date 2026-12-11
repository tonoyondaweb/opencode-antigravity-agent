import os from "node:os";
import path from "node:path";

export type AuthMode = "oauth-personal" | "gemini-api-key" | "agent-platform";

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
}

export interface PluginConfig {
  /** Path to the unmodified `agy` binary (defaults to `agy` on PATH or `~/.local/bin/agy`). */
  readonly agyPath: string;
  /** Custom agent name passed to `agy acp --agent <name>` to strip built-in tools. */
  readonly agentName: string;
  /** Whether to disable telemetry on `agy acp` (`--disable-telemetry`). */
  readonly disableTelemetry: boolean;
  /**
   * Idle timeout in ms before retiring an unused `agy acp` worker process (default: 15 min).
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

  const disableTelemetry = raw?.disableTelemetry === true;
  const idleTimeoutMs =
    typeof raw?.idleTimeoutMs === "number" && raw.idleTimeoutMs >= 0 ? raw.idleTimeoutMs : 15 * 60_000;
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
      : 8_000;
  const toolCallBatchMs =
    typeof raw?.toolCallBatchMs === "number" && raw.toolCallBatchMs >= 0
      ? raw.toolCallBatchMs
      : 20;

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
    disableTelemetry,
    idleTimeoutMs,
    maxResidentSessions,
    compactionHeadroomTokens,
    maxMcpToolOutputChars,
    toolCallBatchMs,
    accountLabels,
    profiles: profiles.length > 0 ? profiles : [{ id: "default", name: "Antigravity", authMode: "oauth-personal" }],
  };
}

export function profileProviderId(profile: ProfileConfig): string {
  return profile.id === "default" ? PROVIDER_ID : `${PROVIDER_ID}:${profile.id}`;
}

export function profileDataRoot(profile: ProfileConfig): string {
  const geminiDir = profile.geminiDir ?? path.join(os.homedir(), ".gemini");
  const appDataDir = profile.appDataDir ?? "antigravity-cli";
  return path.join(geminiDir, appDataDir);
}
