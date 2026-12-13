import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProfileConfig } from "../config.js";

export interface BridgeAgentFileOptions {
  /**
   * Whether to set `excludeDefaultComponents: true` in the custom agent frontmatter.
   * Defaults to `false` so Antigravity's default prompt components stay intact while
   * built-in tools remain disabled (`tools: []`) in favor of OpenCode's MCP tools.
   */
  readonly excludeDefaultComponents?: boolean;
}

/**
 * Writes the custom agent definition used with `agy acp --agent <name>`.
 * Setting `tools: []` and `inheritCustomizations: false` ensures workspace tool calls
 * route through the `opencode` MCP server so OpenCode owns permissions, diffs, and execution.
 *
 * Uses write-if-changed + atomic temp-file rename so concurrent session/subagent startups
 * never observe a partially written file.
 */
export async function ensureBridgeAgentFile(
  agentName: string,
  profile: ProfileConfig,
  options?: BridgeAgentFileOptions,
): Promise<string> {
  const geminiRoot = profile.geminiDir ?? path.join(os.homedir(), ".gemini");
  const agentsDir = path.join(geminiRoot, "config", "agents");
  await fs.mkdir(agentsDir, { recursive: true });

  const excludeDefaultComponents = options?.excludeDefaultComponents === true;
  const filePath = path.join(agentsDir, `${agentName}.agent.md`);
  const content = `---
name: ${agentName}
description: OpenCode ACP agent using OpenCode MCP tools
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
excludeDefaultComponents: ${excludeDefaultComponents ? "true" : "false"}
---

Use the tools provided by the \`opencode\` MCP server (directly declared \`mcp_opencode_*\` tools, or \`call_mcp_tool\` with \`ServerName: "opencode"\` and the \`opencode_\` prefixed tool name if lazy) for workspace actions, and follow the appended session instructions. Prefer the \`opencode\` MCP tools, \`<background-result>\` notifications, and session temp/workspace paths over \`manage_task\` or Antigravity's \`brain/\` artifacts directory. Each \`opencode\` MCP tool call returns up to ~9.6 KB; keep small or dependent operations batched in one call, and filter large outputs in your script or split independent large reads across parallel tool calls.
`;

  try {
    const existing = await fs.readFile(filePath, "utf8");
    if (existing === content) return filePath;
  } catch {
    // File does not exist yet or cannot be read; write it atomically below.
  }

  const tmpPath = path.join(agentsDir, `.${agentName}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  await fs.writeFile(tmpPath, content, "utf8");
  await fs.rename(tmpPath, filePath);
  return filePath;
}
