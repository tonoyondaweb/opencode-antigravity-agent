# opencode-antigravity-agent

Standalone **OpenCode v2.5+** server plugin (`@opencode/plugin`) that bridges Google Antigravity models into OpenCode over the **unmodified official `agy acp` CLI**, engineered around **prompt-cache efficiency, low-overhead tool calling, lossless session continuity, and strict OpenCode ownership**.

> [!WARNING]
> **Terms of Service & Account-Safety Notice**
>
> Connecting third-party coding harnesses to Google Antigravity—especially on **consumer Google OAuth subscriptions**—carries real risk of rate limits (`429`) or account restrictions if Google's anti-abuse heuristics flag automated/third-party usage patterns. Even though this plugin uses only the official, unmodified `agy acp` binary and avoids known abuse/fingerprinting patterns, **no third-party bridge can guarantee compliance or immunity from enforcement**.
>
> - Prefer **Gemini Enterprise / Vertex AI (ADC)** or **billed Gemini API Key** profiles over consumer OAuth accounts when possible.
> - Keep the conservative defaults (`excludeDefaultComponents: false`, `allowCacheWarming: false`, `processPerSession: false`) unless you understand the trade-offs.
> - Use this plugin at your own discretion and review Google's current Terms of Service before enabling it.

---

## Driving Design Principles

This plugin is built around three non-negotiable principles designed to keep OpenCode first-class while minimizing ToS / anti-abuse friction:

1. **Official, Unmodified `agy acp` Transport Only**
   - Communicates exclusively over standard ACP JSON-RPC (`agy acp --stdio`) using the unmodified local `agy` binary.
   - Never scrapes private endpoints, patches binaries, extracts/replays OAuth tokens directly, or spoofs client headers.
   - Each profile is isolated via Antigravity's native `--gemini-dir` and `--app-data-dir` flags and authenticates via official `agy acp --login`, `GEMINI_API_KEY`, or Google Cloud ADC.
2. **Non-Adversarial Runtime Hygiene**
   - **Zero synthetic keepalive / cache-warming traffic**: `allowCacheWarming` defaults to `false` and is enforced across provider/model transforms and request hooks so idle sessions never send phantom pings.
   - **Shared profile daemon instead of process storms**: Multiplexes sessions onto one resident `agy acp` process per profile (`processPerSession: false` default) with automatic idle eviction (`idleTimeoutMs: 30m`) and LRU capping (`maxResidentSessions: 6`).
   - **Default prompt components preserved by default**: Keeps `excludeDefaultComponents: false` in the custom agent file so Antigravity's standard system scaffolding stays intact instead of mimicking stripped-harness fingerprints.
3. **OpenCode Owns Execution, Orchestration, Modes, & History**
   - Antigravity's built-in workspace tools (`view_file`, `edit_file`, `run_command`, `invoke_subagent`, etc.) and default customizations are deterministically disabled (`tools: []`, `inheritCustomizations: false`, `--include-default-customizations=false`).
   - Antigravity's `orchestrator` meta-models are excluded from the probed catalog by default (`includeOrchestratorModels: false`) so OpenCode owns multi-model delegation and subagents.
   - ACP session mode is deterministically locked to `"default"` (preventing Antigravity's competing `<PLAN>` mode from activating) so OpenCode owns `build` ↔ `plan` modes, permissions, diffs, and compaction.

---

## Core Engineering Optimizations

### 1. Direct Eager MCP Tool Declarations (`antigravity/alwaysLoad`) with Schema Budgeting
- `agy 1.5.26+` loads client-configured MCP servers lazily behind `call_mcp_tool` by default. With `tools: []` disabling Antigravity's `view_file`, models cannot read lazy schema JSON files from disk before turn 1.
- `OpenCodeMcpServer` solves this cleanly by attaching per-tool `_meta: { "antigravity/alwaysLoad": true }` (`eagerMcpTools: true` default) up to a safe ceiling (`20` tools / `24 KB` cumulative schema bytes):
  - OpenCode's Code Mode tools (`~7.4 KB` across 5 tools) and standard built-ins are declared **directly as top-level `mcp_opencode_*` tools** with full schemas and descriptions, eliminating the outer `call_mcp_tool` wrapper completely.
  - Because tool declarations live in the static prefix, they warm the KV cache immediately after Step 1 while overflow tools in oversized catalogs safely stay lazy.

### 2. End-to-End Prompt KV-Cache Preservation
- **Warm in-place compaction**: Compaction runs directly on the live (or resumed) `agySessionId` with the same attached MCP server instead of forking to a new session ID—achieving **~86–97% KV-cache hits** on compaction turns.
- **Incremental `build` ↔ `plan` mode-switch diffs**: When the base system prompt changes while conversation history stays intact, `diffSystemPrompt()` delivers only the changed section via `<system-update>` (~94% smaller delta) instead of rotating the ACP session and cold-prefilling the entire history.
- **Append-only tool catalog + loopback port affinity**: Advertised MCP tools never churn across mode toggles (inactive tools are gated at call time), and `OpenCodeMcpServer` rebinds the session's `preferredPort` on `session/resume` so `agy acp` receives the identical MCP endpoint URL and keeps server-side cache affinity.
- **Aligned 30-minute cache/eviction lifecycle**: Advertises `settings.cache.ttl: "30m"` aligned with `idleTimeoutMs: 1800000` so OpenCode's idle compaction runs inside the warm cache window before idle eviction.

### 3. Native Per-Turn `session/fork` Rewind on Undo / Revert / Edit
- Captures step-keyed ACP `messageId` values (`agent_message_chunk` / `agent_thought_chunk`) as persisted per-turn checkpoints (`SessionHistoryRecord.checkpoints`).
- When OpenCode undoes, reverts, or edits a previous turn, the bridge rewinds **both live and evicted/persisted sessions** natively via `session/fork` (`_meta.jetbrains.air.fork: { messageId }`) instead of flattening the conversation into a `<conversation_context>` text dump.
- **Cache-parity note**:
  - Under the conservative default (`excludeDefaultComponents: false`), `<user_information>` embeds the new forked `Conversation ID` near the top of the prompt, so Turn 1 after a `session/fork` pays a one-turn cold prefill before re-warming on Turn 2+ (while preserving 100% lossless structured history).
  - Under opt-in `excludeDefaultComponents: true` (e.g., on Enterprise/Vertex/API-key profiles), `<user_information>` is omitted and per-turn `session/fork` achieves immediate Turn-1 KV-cache hits (~85%+) matching OpenCode's stateless native providers.
- When a true session rotation is required (such as after OpenCode compaction), `<conversation_context>` budgets up to `36,000` chars (well under `agy acp`'s ~60 KB `<USER_REQUEST>` truncation ceiling) and preserves the latest historical message (e.g., a compaction summary) up to `16,000` chars without 4 KB truncation.

### 4. Permutation-Safe MCP Output Budgeting (`output-guard.ts`)
- `agy acp` silently offloads MCP tool outputs exceeding ~10 KB, which can drop small sibling fields and tail compiler/test errors.
- Before returning tool output over MCP (`maxMcpToolOutputChars: 9600`), `output-guard.ts` losslessly compacts JSON, protects small fields intact, applies head+tail slicing to oversized fields, preserves multimodal image/audio blocks, and saves the full raw output to OpenCode's pre-approved temp directory with the path noted inline.

### 5. Accurate Per-Model Probing, Parallel Batching, & Quota Visibility
- **Exact per-model thinking variants**: Parses `session.models.availableModels` so each model advertises only the reasoning effort levels it actually supports (e.g., `gemini-4-neon` / `gemini-4-hydrogen` expose `low/medium/high/xhigh`, while `gemini-4-carbon` and `claude-*-5-5` expose `low/medium/high` without unsupported `xhigh`).
- **Parallel tool-call batching**: Groups concurrent MCP tool calls arriving within `toolCallBatchMs` (`20ms` default) into a single OpenCode step with accurate single-step occupancy and delta token accounting.
- **Live quota inspection & RPC**: Exposes the `antigravity_quota` tool, `/antigravity-quota` command, and typed `opencode-antigravity-agent/rpc` (`AntigravityQuotaRpc`) backed by a 60s SWR/singleflight cache.

---

## Authentication & Multi-Profile Isolation

- **Sign in with Google (OAuth)**: Interactive `agy acp --login` directly from OpenCode's provider settings (`/connect`), creating an isolated profile directory under `~/.opencode/antigravity-profiles/<id>` and cleaning up managed directories on revoke.
- **Gemini API Key**: Direct keys or environment variables (`GEMINI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, `GOOGLE_API_KEY`), inheriting canonical `models.dev` pricing metadata when available.
- **Gemini Enterprise / Vertex AI**: Google Cloud Application Default Credentials (ADC) with project & region selection.
- **Live auth health**: Reports `needs_auth` when credentials expire or probes fail, and clears it automatically on the next successful probe or turn.

---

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
| `excludeDefaultComponents` | `boolean` | `false` | Sets `excludeDefaultComponents: true` in the custom agent frontmatter to strip Antigravity's default prompt sections (also unlocks Turn-1 KV-cache hits on `session/fork`; opt-in). |
| `eagerMcpTools` | `boolean` | `true` | Marks `opencode` MCP tools with `_meta["antigravity/alwaysLoad"]: true` (up to `20` tools / `24 KB` schema budget) so `agy acp` declares them directly as top-level tools instead of lazy `call_mcp_tool`. |
| `includeOrchestratorModels` | `boolean` | `false` | Includes Antigravity's built-in `orchestrator` meta-models in the probed catalog. Disabled by default so OpenCode owns orchestration. |
| `processPerSession` | `boolean` | `false` | Passes `--process-per-session` and spawns a dedicated `agy acp` process per session instead of multiplexing onto one shared process per profile. |
| `disableTelemetry` | `boolean` | `false` | Passes `--disable-telemetry` to `agy acp`. |
| `idleTimeoutMs` | `number` | `1800000` (30m) | Idle duration before retiring a resident `agy acp` worker (later resumed via `session/resume`). `0` disables time-based eviction. |
| `maxResidentSessions` | `number` | `6` | Maximum resident `agy acp` sessions kept in memory per profile (LRU eviction). `0` for unlimited. |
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

- `agyPath`, `agentName`, `excludeDefaultComponents`, `eagerMcpTools`, `includeOrchestratorModels`, `processPerSession`, `disableTelemetry`, `titleModel`
- `authMode`, `geminiDir` (or `configDir`), `appDataDir`
- `geminiApiKey` (or `apiKey`), `gcpProject` (or `project`), `gcpLocation` (or `location`)
- `rpcTimeoutMs` (or `timeout`)
- `env` (`Record<string, string>` merged into the `agy acp` subprocess environment)

---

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

---

## Source Layout

```text
src/
├── index.ts                     # Plugin entrypoint, lifecycle wiring, event subscriptions
├── config.ts                    # PluginConfig / ProfileConfig parsing & provider runtime overrides
├── provider.ts                  # Model catalog probing, caching, metadata, & cache-warming enforcement
├── integration.ts               # OAuth, API key, env, Vertex AI, & pre-configured profile integrations
├── hooks.ts                     # aisdk("sdk"), session("model.request"), retry, & idle hooks
├── sessions.ts                  # SessionManager: shared daemon, resume, warm compaction, rewind fork, & eviction
├── session-store.ts             # Persisted OpenCode <-> ACP session bindings & turn checkpoints
├── quota.ts                     # antigravity_quota tool, /antigravity-quota command, & SWR quota service
├── rpc.ts                       # AntigravityQuotaRpc definition (exported as ./rpc)
├── acp/
│   ├── agent-file.ts            # Minimal isolated bridge .agent.md generator
│   ├── client.ts                # JSON-RPC 2.0 client over unmodified agy acp stdio
│   ├── errors.ts                # ACP error classification -> structured APICallError
│   ├── probe.ts                 # Per-model effort probing, orchestrator filtering, & login helpers
│   ├── quota.ts                 # agy usage --json runner & report formatter
│   └── types.ts                 # ACP protocol types
├── language-model/
│   ├── model.ts                 # LanguageModelV3 adapter (doStream / doGenerate / response-metadata)
│   ├── convert-prompt.ts        # LanguageModelV3Prompt -> ACP blocks, seed budgeting, & <system-update> diffs
│   ├── convert-stream.ts        # ACP session updates & usage -> LanguageModelV3StreamPart
│   └── request-kind.ts          # RequestKind & internal header constants
├── mcp/
│   ├── server.ts                # Loopback Streamable HTTP MCP server with eager alwaysLoad budgeting
│   ├── output-guard.ts          # Permutation-safe JSON compaction, field budgeting, & temp-file spillover
│   ├── pending.ts               # PendingTools pause/resume bridge & parallel tool batching
│   └── names.ts                 # Stable MCP tool naming helpers
└── sync/
    ├── decide.ts                # History sync decisions (continue, catch-up, rewind fork, rotate)
    └── fingerprint.ts           # Deterministic message history fingerprinting
```

---

## Development

```bash
bun install
bun run typecheck
bun test
bun run build
```