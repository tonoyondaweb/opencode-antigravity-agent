# opencode-antigravity-agent

Standalone **OpenCode v2.5+** plugin (`@opencode/plugin`) that drives Google Antigravity through the unmodified local **`agy acp`** runtime while keeping **tool execution, permissions, compaction, and session history on OpenCode’s side**.

## Architecture

Mirrors OpenCode’s native `claude-agent` plugin architecture:

1. **Unmodified `agy acp` subprocess (`--process-per-session --include-default-customizations=false --agent opencode-bridge`)**
   - Uses a minimal custom agent (`.agent.md` with `tools: []`, `inheritCustomizations: false`, `excludeDefaultComponents: true`) so Antigravity’s built-in tools and default prompt blocks stay out of the way.
   - Authentication stays completely inside `agy`—no OAuth token extraction or raw LLM proxying.
2. **OpenCode-owned tools via local HTTP MCP (`PendingTools` bridge)**
   - Exposes OpenCode’s active `options.tools` on `127.0.0.1:0` and passes it in `session/new` (`mcpServers`).
   - When Antigravity calls a tool, the MCP handler pauses while OpenCode runs the tool natively (permissions, diffs, snapshots, DB persistence) and resumes the open `agy acp` turn with the tool result.
   - Keeps the advertised core tool schema stable across `build` ↔ `plan` switches (gating inactive tools in `tools/call`) to preserve LLM prompt cache.
3. **100% OpenCode-owned compaction & `session/fork` branching**
   - Relays live `usage_update` (`used`, `size`) to OpenCode and advertises `contextWindow - compactionHeadroomTokens` so OpenCode always triggers compaction before Antigravity’s internal ceiling.
   - Uses native `session/fork` for `compaction` and `generate` branches to reuse prompt cache.
   - Detects compacted/rewritten histories via `SyncDecision` and rotates to a fresh `agy acp` session seeded with OpenCode’s compacted summary.
4. **Multi-profile support**
   - Supports multiple isolated `agy` profiles (`oauth-personal` via `--gemini-dir` / `--app-data-dir`, `gemini-api-key`, and `agent-platform` / Vertex ADC).

## Quick Start

```bash
# 1. Build & test
bun install
bun run typecheck
bun test
bun run build
```

### Example OpenCode Plugin Configuration

```jsonc
{
  "plugin": [
    [
      "file:///Users/tonoy/workspace/opencode-antigravity-agent",
      {
        "agyPath": "~/.local/bin/agy",
        "compactionHeadroomTokens": 64000,
        "profiles": [
          {
            "id": "default",
            "name": "Antigravity (Default)",
            "authMode": "oauth-personal"
          },
          {
            "id": "work",
            "name": "Antigravity (Work)",
            "authMode": "oauth-personal",
            "geminiDir": "~/.gemini-profiles/work",
            "appDataDir": "antigravity-acp"
          },
          {
            "id": "api-key",
            "name": "Antigravity (Gemini API Key)",
            "authMode": "gemini-api-key",
            "geminiApiKey": "${GEMINI_API_KEY}"
          }
        ]
      }
    ]
  ]
}
```
