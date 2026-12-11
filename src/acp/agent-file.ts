import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProfileConfig } from "../config.js";

/**
 * Writes the isolated custom agent definition used with `agy acp --agent <name>`.
 * Setting `tools: []`, `inheritCustomizations: false`, and `excludeDefaultComponents: true`
 * strips Antigravity's built-in tools and default prompt blocks so OpenCode's MCP tools
 * and instructions remain the single source of truth.
 *
 * Uses write-if-changed + atomic temp-file rename so concurrent session/subagent startups
 * never observe a partially written file.
 */
export async function ensureBridgeAgentFile(agentName: string, profile: ProfileConfig): Promise<string> {
  const geminiRoot = profile.geminiDir ?? path.join(os.homedir(), ".gemini");
  const agentsDir = path.join(geminiRoot, "config", "agents");
  await fs.mkdir(agentsDir, { recursive: true });

  const filePath = path.join(agentsDir, `${agentName}.agent.md`);
  const content = `---
name: ${agentName}
description: Minimal OpenCode bridge agent (built-in tools disabled; uses OpenCode MCP tools)
mainAgent: true
subagent: false
tools: []
inheritCustomizations: false
excludeDefaultComponents: true
---

You are operating inside OpenCode.
- Use ONLY the tools exposed by the \`opencode\` MCP server (invoked via \`call_mcp_tool\` with \`ServerName: "opencode"\` and the \`opencode_\` prefixed tool name).
- NEVER call Antigravity's built-in \`manage_task\` tool; task and subagent orchestration is handled by OpenCode.
- Follow the workspace instructions and role constraints supplied by OpenCode.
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
