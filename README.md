# opencode-antigravity-agent

Standalone **OpenCode v2.5+** server plugin (`@opencode/plugin`) that integrates Google Antigravity models into OpenCode through the unmodified local `agy acp` CLI while keeping **tool execution, permissions, compaction, and session history owned by OpenCode**.

## What This Plugin Provides

### Native OpenCode Provider & Model Integration
- **Dynamic model discovery**: Probes `agy acp` per profile to discover available models, reasoning effort levels (`variants`), and context windows, backed by a 60-minute warm catalog cache with in-flight probe deduplication.
- **Full OpenCode model metadata**: Populates `type: "chat"`, `family`, release timestamps, multimodal inputs (`text`, `image`, `audio`, `pdf`), `settings` (`compaction: { type: "summary" }`, `cache.ttl: "30m"`), headroom-adjusted `limit.{context, input, output}`, and `compatibility` flags (`supportsEffortUpdates`, `supportsSystemUpdates`, `streamUsage`, `requireFinishReason`).
- **Subscription vs. billed pricing**: Subscription OAuth profiles report empty cost arrays; billed Gemini API Key and Vertex AI profiles inherit canonical `models.dev` pricing from OpenCode's reference catalogs when available.
- **`LanguageModelV3` & error parity**: Emits `stream-start`, `response-metadata`, streaming text/reasoning/tool-call parts, accurate single-step usage accounting, and structured `APICallError` responses (classifying auth `401`, rate-limit/quota `429` with `Retry-After`, and non-retryable errors).

### Authentication & Multi-Profile Isolation
- **Sign in with Google (OAuth)**: Interactive `agy acp --login` flow directly from OpenCode's provider settings. Automatically creates an isolated profile directory under `~/.opencode/antigravity-profiles/<id>`, labels connections by account email/tier (with optional custom `accountLabels`), and cleans up managed directories on revoke.
- **Gemini API Key**: Supports direct keys and standard environment variables (`GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `GOOGLE_API_KEY`).
- **Gemini Enterprise / Vertex AI**: Supports Google Cloud Application Default Credentials (ADC) with a region selector.
- **Pre-configured profiles**: Explicit `opencode.json` profiles (with `geminiDir`, `geminiApiKey`, or `gcpProject`) are automatically registered as connected integrations with singleflight deduplication across concurrent OpenCode locations.
- **Live auth health**: Reports `needs_auth` connection status when credentials expire or probes fail, and clears it automatically once a probe or turn succeeds.

### OpenCode-Owned Tool Execution (Local HTTP MCP Bridge)
- **Custom MCP bridge agent**: Generates a minimal `.agent.md` (`tools: []`, `inheritCustomizations: false`, `excludeDefaultComponents: false` by default) and launches `agy acp` with `--agent <agentName>` so workspace tool calls route through OpenCode's MCP server while Antigravity keeps its default prompt components.
- **Loopback MCP server**: Exposes OpenCode's active `LanguageModelV3` function tools over an ephemeral `127.0.0.1` Streamable HTTP MCP server (`PendingTools` bridge). When the model invokes a tool, the MCP call pauses while OpenCode executes it natively (with OpenCode's permissions, diffs, and persistence) and resumes the open ACP turn with the tool result.
- **Prompt-cache & output hygiene**: Keeps the advertised core tool schema stable across mode switches (gating inactive tools at call time), batches concurrent parallel tool calls (`toolCallBatchMs`), and spills oversized text tool results to temporary files with a preview (`maxMcpToolOutputChars`).

### Session Lifecycle, Resume, & Compaction
- **Shared profile daemon & persistent session resume**: Multiplexes sessions onto a single shared `agy acp` process per profile (opt-in `processPerSession: true` for isolated workers) and persists OpenCode-to-ACP session bindings so idle-evicted or LRU-evicted sessions (`idleTimeoutMs`, `maxResidentSessions`) reattach transparently via `session/resume` on the next turn.
- **Subagent & interrupt cleanup**: Arms idle eviction timers automatically when turns complete, retires subagent sessions immediately on idle, and reaps paused/in-flight turns on `session.deleted`, `session.idle`, `session.execution.interrupted`, and `session.execution.failed`.
- **History sync & warm mode switches**: Compares OpenCode's message history against the live ACP session (`SyncDecision`) to handle normal continuations, inline `<system-update>` delivery (including preserving the warm KV cache across agent/mode switches like `build` ↔ `plan`), forks, rewinds, and post-compaction session rotation.
- **OpenCode-owned compaction**: Advertises `contextWindow - compactionHeadroomTokens` so OpenCode triggers compaction before Antigravity's internal ceiling. Runs compaction turns in-place on the live or resumed ACP session (preserving KV cache and rejecting any stray tool calls) and retires the pre-compaction worker afterward. Auxiliary `generate` branches use native `session/fork` when available.

### Enforced Cache-Warming Policy
- By default (`allowCacheWarming: false`), the plugin enforces `settings.cache.warming = false` on all Antigravity providers and models—overriding top-level `warming`, `providers.<id>.settings.cache.warming`, and per-model warming overlays across config reloads—and rejects explicitly tagged warming requests before spawning `agy acp`.
- Can be opted into globally (`allowCacheWarming: true`) or per profile (`profile.allowCacheWarming`).

### Quota Inspection (Tool, Command, & Plugin RPC)
- **`antigravity_quota` tool**: Inspects per-account 5-hour and weekly quota remaining and reset times.
- **`/antigravity-quota` slash command**: Prints a formatted per-account quota report directly in chat (accepts an optional profile ID or name).
- **`antigravity.quota` Plugin RPC (`opencode-antigravity-agent/rpc`)**: Exposes `AntigravityQuotaRpc` (`list` method and `updated` event) with 60-second stale-while-revalidate (SWR) caching, singleflight deduplication, background pre-warming, and throttled post-turn refreshes so TUI/GUI panels can read quotas without duplicating `agy usage --json` calls.

## Requirements

- **OpenCode** `>= 2.5.0`
- Unmodified local **`agy`** CLI binary (resolved from `agyPath`, `OPENCODE_AGY_PATH`, or `~/.local/bin/agy`)

## Configuration

Add the plugin to `~/.config/opencode/opencode.json` (or a project `opencode.json`):

### Minimal Setup (Sign in via OpenCode UI)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "file:///path/to/opencode-antigravity-agent"
    }
  ]
}
```

Open OpenCode's provider settings (or run `/connect`), select **Antigravity**, and sign in with Google, an API key, or Vertex AI.

### Multi-Profile Setup

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "file:///path/to/opencode-antigravity-agent",
      "options": {
        "agyPath": "~/.local/bin/agy",
        "compactionHeadroomTokens": 64000,
        "allowCacheWarming": false,
        "accountLabels": {
          "you@example.com": "Personal"
        },
        "profiles": [
          {
            "id": "work",
            "name": "Antigravity (Work)",
            "label": "Work",
            "authMode": "oauth-personal",
            "geminiDir": "~/.opencode/antigravity-profiles/work",
            "appDataDir": "antigravity-acp"
          },
          {
            "id": "api-key",
            "name": "Antigravity (API Key)",
            "authMode": "gemini-api-key",
            "geminiApiKey": "{env:GEMINI_API_KEY}"
          },
          {
            "id": "vertex",
            "name": "Antigravity (Vertex)",
            "authMode": "agent-platform",
            "gcpProject": "my-gcp-project",
            "gcpLocation": "global"
          }
        ]
      }
    }
  ]
}
```

Profile `id: "default"` registers provider ID `antigravity-agent`; named profiles register `antigravity-agent:<id>` (for example, `antigravity-agent:work`).

### Plugin Options (`PluginConfig`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `agyPath` | `string` | `$OPENCODE_AGY_PATH` or `~/.local/bin/agy` | Path to the unmodified `agy` binary. |
| `agentName` | `string` | `"opencode-bridge"` | Custom agent name written under `<geminiDir>/config/agents/` and passed to `agy acp --agent`. |
| `excludeDefaultComponents` | `boolean` | `false` | Sets `excludeDefaultComponents: true` in the custom agent frontmatter to strip Antigravity's default prompt components. |
| `processPerSession` | `boolean` | `false` | Passes `--process-per-session` and spawns a dedicated `agy acp` process per session instead of multiplexing onto one shared process per profile. |
| `disableTelemetry` | `boolean` | `false` | Passes `--disable-telemetry` to `agy acp`. |
| `idleTimeoutMs` | `number` | `1800000` (30m) | Idle duration before retiring a resident `agy acp` worker (later resumed via `session/resume`). `0` disables time-based eviction. |
| `maxResidentSessions` | `number` | `6` | Maximum resident `agy acp` workers kept in memory per profile (LRU eviction). `0` for unlimited. |
| `compactionHeadroomTokens` | `number` | `64000` | Safety margin subtracted from reported context window when advertising `limit.context`. |
| `maxMcpToolOutputChars` | `number` | `9600` | Max total UTF-8 bytes across an MCP tool result before lossless per-field compaction/budgeting and spilling overflow to a temp file. `0` disables spilling. |
| `toolCallBatchMs` | `number` | `20` | Batching window (ms) for grouping concurrent parallel MCP tool calls emitted in the same turn. |
| `allowCacheWarming` | `boolean` | `false` | When `false`, enforces `settings.cache.warming = false` across provider/model transforms and blocks warming requests. Set `true` to opt in. |
| `titleModel` | `string` | `undefined` | Optional Antigravity model (`"gemini-3-flash"`, `"gemini-3-flash#minimal"`, or `"antigravity-agent[:profile]/modelID[#effort]"`) used for session titles when OpenCode's `agents.title.model` is unset. Only Antigravity-provided models are accepted; falls back to the active model if unset or failing. |
| `accountLabels` | `Record<string, string>` | `{}` | Custom display labels keyed by Google account email (case-insensitive). |
| `profiles` | `ProfileConfig[]` | 1 `default` profile | Configured Antigravity profiles. |

### Profile Options (`ProfileConfig`)

| Option | Type | Description |
| --- | --- | --- |
| `id` | `string` | Unique profile ID (`"default"` maps to `antigravity-agent`; others map to `antigravity-agent:<id>`). |
| `name` | `string` | Display name shown in OpenCode. |
| `label` | `string` | Optional short account label (inferred from parenthesized suffix in `name` if omitted). |
| `authMode` | `"oauth-personal" \| "gemini-api-key" \| "agent-platform"` | Authentication mode for this profile (default: `"oauth-personal"`). |
| `geminiDir` | `string` | Isolated Gemini config directory passed via `--gemini-dir`. |
| `appDataDir` | `string` | Isolated app data subdirectory passed via `--app-data-dir`. |
| `geminiApiKey` | `string` | API key used when `authMode` is `"gemini-api-key"`. |
| `gcpProject` | `string` | Google Cloud project ID used when `authMode` is `"agent-platform"`. |
| `gcpLocation` | `string` | Google Cloud region/location (e.g. `"global"`, `"us-central1"`) for `"agent-platform"`. |
| `allowCacheWarming` | `boolean` | Optional per-profile override for `PluginConfig.allowCacheWarming`. |
| `titleModel` | `string` | Optional per-profile override for `PluginConfig.titleModel`. |

### Standard `providers.<id>` Runtime Overrides

OpenCode provider-level overrides configured under `providers.<providerID>.settings` are also honored at runtime:

- `agyPath`, `agentName`, `excludeDefaultComponents`, `processPerSession`, `disableTelemetry`, `titleModel`
- `authMode`, `geminiDir` (or `configDir`), `appDataDir`
- `geminiApiKey` (or `apiKey`), `gcpProject` (or `project`), `gcpLocation` (or `location`)
- `rpcTimeoutMs` (or `timeout`)
- `env` (`Record<string, string>` merged into the `agy acp` subprocess environment)

## Consuming Quota RPC from Another Plugin

Other OpenCode server or UI plugins can import the typed RPC contract from `opencode-antigravity-agent/rpc`:

```ts
import { AntigravityQuotaRpc } from "opencode-antigravity-agent/rpc";

const snapshot = await ctx.rpc.call(AntigravityQuotaRpc, "list", {
  profileId: "work", // optional
  refresh: false,    // optional: true bypasses the 60s SWR cache
});
```

Listen for background updates via the `updated` event (`{ profileId?: string, fetchedAt: number }`).

## Source Layout

```text
src/
├── index.ts                     # Plugin entrypoint, lifecycle wiring, event subscriptions
├── config.ts                    # PluginConfig / ProfileConfig parsing & provider runtime overrides
├── provider.ts                  # Model catalog probing, caching, metadata, & cache-warming enforcement
├── integration.ts               # OAuth, API key, env, Vertex AI, & pre-configured profile integrations
├── hooks.ts                     # aisdk("sdk"), session("model.request"), retry, & idle hooks
├── sessions.ts                  # SessionManager: worker lifecycle, resume, compaction, fork, & LRU/idle eviction
├── session-store.ts             # Persisted OpenCode <-> ACP session bindings
├── quota.ts                     # antigravity_quota tool, /antigravity-quota command, & SWR quota service
├── rpc.ts                       # AntigravityQuotaRpc definition (exported as ./rpc)
├── acp/
│   ├── agent-file.ts            # Minimal isolated bridge .agent.md generator
│   ├── client.ts                # JSON-RPC 2.0 client over unmodified agy acp stdio
│   ├── errors.ts                # ACP error classification -> structured APICallError
│   ├── probe.ts                 # Model/effort/context probing & login flow helpers
│   ├── quota.ts                 # agy usage --json runner & report formatter
│   └── types.ts                 # ACP protocol types
├── language-model/
│   ├── model.ts                 # LanguageModelV3 adapter (doStream / doGenerate / response-metadata)
│   ├── convert-prompt.ts        # LanguageModelV3Prompt -> ACP blocks & inline <system-update> extraction
│   ├── convert-stream.ts        # ACP session updates & usage -> LanguageModelV3StreamPart
│   └── request-kind.ts          # RequestKind & internal header constants
├── mcp/
│   ├── server.ts                # Loopback Streamable HTTP MCP server for OpenCode tools
│   ├── pending.ts               # PendingTools pause/resume bridge & parallel tool batching
│   └── names.ts                 # Stable MCP tool naming helpers
└── sync/
    ├── decide.ts                # History sync decisions (continue, fork, compact-rotate, rewind)
    └── fingerprint.ts           # Deterministic message history fingerprinting
```

## Development

```bash
bun install
bun run typecheck
bun test
bun run build
```
