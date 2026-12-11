import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider";

const PREFIX = "opencode_";

/**
 * Converts an OpenCode tool name to a safe MCP tool name and back.
 */
export function toMcpToolName(originalName: string): string {
  const sanitized = originalName.replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${PREFIX}${sanitized}`;
}

export function findOriginalTool(
  mcpName: string,
  tools: readonly LanguageModelV3FunctionTool[],
): LanguageModelV3FunctionTool | undefined {
  for (const tool of tools) {
    if (toMcpToolName(tool.name) === mcpName || tool.name === mcpName) {
      return tool;
    }
  }
  return undefined;
}
