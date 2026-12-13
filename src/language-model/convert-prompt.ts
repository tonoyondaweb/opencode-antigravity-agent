import type {
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3Prompt,
} from "@ai-sdk/provider";
import type { AcpPromptBlock } from "../acp/types.js";
import type { McpToolCallResult, McpToolContent } from "../mcp/pending.js";
import { toMcpToolName } from "../mcp/names.js";

export interface ExtractedToolResult {
  readonly toolCallId: string;
  readonly result: McpToolCallResult;
}

/**
 * Extracts the leading base system prompt messages (before the first non-system message)
 * for `session/new` `appendSystemPrompt` or compaction instructions.
 */
export function extractSystemPrompt(prompt: LanguageModelV3Prompt): string | undefined {
  const parts: string[] = [];
  for (const msg of prompt) {
    if (msg.role !== "system") break;
    if (msg.content.trim().length > 0) {
      parts.push(msg.content);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function splitSystemBlocks(text: string): string[] {
  return text
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0);
}

/**
 * Computes a compact paragraph-level diff between the previously delivered base system prompt
 * and a newly updated base system prompt (e.g. when toggling `build` <-> `plan` mode).
 *
 * Returns:
 * - `undefined` when the two prompts are identical after normalization.
 * - A compact `<system-update>`-ready delta listing superseded and newly active blocks when
 *   the delta is meaningfully smaller than resending `current` verbatim (< 75% of `current.length`).
 * - `current` verbatim whenever `previous` is absent or most of the prompt changed.
 */
export function diffSystemPrompt(previous: string | undefined, current: string): string | undefined {
  const currTrimmed = current.trim();
  if (!currTrimmed) return undefined;
  if (!previous || !previous.trim()) return currTrimmed;
  if (previous.trim() === currTrimmed) return undefined;

  const prevBlocks = splitSystemBlocks(previous);
  const currBlocks = splitSystemBlocks(currTrimmed);

  const currCounts = new Map<string, number>();
  for (const b of currBlocks) {
    currCounts.set(b, (currCounts.get(b) ?? 0) + 1);
  }
  const removed: string[] = [];
  for (const b of prevBlocks) {
    const remaining = currCounts.get(b) ?? 0;
    if (remaining > 0) {
      currCounts.set(b, remaining - 1);
    } else {
      removed.push(b);
    }
  }

  const prevCounts = new Map<string, number>();
  for (const b of prevBlocks) {
    prevCounts.set(b, (prevCounts.get(b) ?? 0) + 1);
  }
  const added: string[] = [];
  for (const b of currBlocks) {
    const remaining = prevCounts.get(b) ?? 0;
    if (remaining > 0) {
      prevCounts.set(b, remaining - 1);
    } else {
      added.push(b);
    }
  }

  if (removed.length === 0 && added.length === 0) return undefined;

  const sections: string[] = [
    "Session instructions updated (all other unchanged prior session instructions remain in effect):",
  ];
  if (removed.length > 0) {
    sections.push(`[No longer active — disregard these prior instructions:]\n${removed.join("\n\n")}`);
  }
  if (added.length > 0) {
    sections.push(`[Now active — follow these updated instructions:]\n${added.join("\n\n")}`);
  }

  const delta = sections.join("\n\n");
  return delta.length < currTrimmed.length * 0.75 ? delta : currTrimmed;
}

const PURE_SYSTEM_UPDATE_RE = /^(?:<system-update>[\s\S]*?<\/system-update>\s*)+$/;
const SYSTEM_UPDATE_BLOCK_RE = /<system-update>([\s\S]*?)<\/system-update>/g;

/**
 * Returns true when OpenCode encoded an incremental harness system notice as a
 * `role: "user"` message containing solely `<system-update>...</system-update>` blocks.
 */
export function isInlineSystemUpdateMessage(msg: LanguageModelV3Message): boolean {
  if (msg.role !== "user" || msg.content.length === 0) return false;
  let combined = "";
  for (const part of msg.content) {
    if (part.type !== "text") return false;
    combined += (combined ? "\n" : "") + part.text;
  }
  const trimmed = combined.trim();
  return trimmed.length > 0 && PURE_SYSTEM_UPDATE_RE.test(trimmed);
}

/**
 * Returns true for both native `role: "system"` messages and OpenCode's `role: "user"`
 * `<system-update>` harness notices.
 */
export function isSystemUpdateMessage(msg: LanguageModelV3Message): boolean {
  return msg.role === "system" || isInlineSystemUpdateMessage(msg);
}

/**
 * Extracts non-empty update body text(s) from either a `role: "system"` message or
 * an OpenCode `role: "user"` `<system-update>` message.
 */
export function extractSystemUpdateTexts(msg: LanguageModelV3Message): string[] {
  if (msg.role === "system") {
    const trimmed = msg.content.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (!isInlineSystemUpdateMessage(msg)) return [];
  const combined = msg.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n")
    .trim();
  const texts: string[] = [];
  for (const match of combined.matchAll(SYSTEM_UPDATE_BLOCK_RE)) {
    const inner = (match[1] ?? "").trim();
    if (inner.length > 0) texts.push(inner);
  }
  return texts;
}

/**
 * Extracts any non-empty system updates (`role: "system"` or `role: "user"` `<system-update>`)
 * appended at or after `fromIndex` (e.g. incremental Code Mode catalog updates or browser tab notices).
 */
export function extractSystemUpdatesSince(
  prompt: LanguageModelV3Prompt,
  fromIndex: number,
): string[] {
  const updates: string[] = [];
  for (let i = Math.max(0, fromIndex); i < prompt.length; i++) {
    const msg = prompt[i]!;
    for (const text of extractSystemUpdateTexts(msg)) {
      updates.push(text);
    }
  }
  return updates;
}

/**
 * Extracts non-empty system updates (`role: "system"` or `role: "user"` `<system-update>`)
 * that appear after or interleaved within the trailing `tool` messages (e.g. mid-turn catalog
 * updates injected while tools were executing).
 */
export function extractSystemUpdatesAfterTrailingTools(prompt: LanguageModelV3Prompt): string[] {
  const firstNonSystemIdx = prompt.findIndex((m) => m.role !== "system");
  const lowerBound = firstNonSystemIdx === -1 ? prompt.length : firstNonSystemIdx;
  const trailing: string[] = [];
  for (let i = prompt.length - 1; i >= lowerBound; i--) {
    const msg = prompt[i]!;
    if (isSystemUpdateMessage(msg)) {
      const texts = extractSystemUpdateTexts(msg);
      for (let j = texts.length - 1; j >= 0; j--) {
        trailing.unshift(texts[j]!);
      }
      continue;
    }
    if (msg.role === "tool") continue;
    break;
  }
  return trailing;
}

/**
 * Extracts trailing `tool-result` parts from the prompt so they can be fed back
 * into paused `PendingTools` MCP requests. Skips trailing/interleaved `system`
 * and `role: "user"` `<system-update>` messages so mid-turn system updates never
 * kill a live paused session.
 */
export function extractTrailingToolResults(prompt: LanguageModelV3Prompt): ExtractedToolResult[] {
  const results: ExtractedToolResult[] = [];
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]!;
    if (isSystemUpdateMessage(msg)) continue;
    if (msg.role !== "tool") break;
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue;
      const out = part.output;
      const content: McpToolContent[] = [];
      let isError = false;
      if (out.type === "text") {
        content.push({ type: "text", text: out.value });
      } else if (out.type === "error-text") {
        content.push({ type: "text", text: out.value });
        isError = true;
      } else if (out.type === "json") {
        content.push({ type: "text", text: JSON.stringify(out.value) });
      } else if (out.type === "error-json") {
        content.push({ type: "text", text: JSON.stringify(out.value) });
        isError = true;
      } else if (out.type === "content") {
        for (const item of out.value) {
          if (item.type === "text") {
            content.push({ type: "text", text: item.text });
          } else if (item.type === "image-data") {
            content.push({ type: "image", data: item.data, mimeType: item.mediaType });
          } else if (item.type === "file-data" && item.mediaType.startsWith("image/")) {
            content.push({ type: "image", data: item.data, mimeType: item.mediaType });
          } else if (item.type === "file-data" && item.mediaType.startsWith("audio/")) {
            content.push({ type: "audio", data: item.data, mimeType: item.mediaType });
          } else if (item.type === "file-data" && item.mediaType === "application/pdf") {
            const name = "filename" in item && typeof item.filename === "string" ? item.filename : "document.pdf";
            content.push({
              type: "resource",
              resource: {
                uri: `file:///${encodeURIComponent(name)}`,
                mimeType: "application/pdf",
                blob: item.data,
              },
            });
          } else if (item.type === "image-url") {
            content.push({ type: "text", text: `[image-url: ${item.url}]` });
          } else if (item.type === "file-url") {
            content.push({ type: "text", text: `[file-url: ${item.url}]` });
          } else {
            content.push({ type: "text", text: `[${item.type}]` });
          }
        }
      } else if (out.type === "execution-denied") {
        content.push({ type: "text", text: out.reason ?? "Tool execution denied by user." });
        isError = true;
      }
      if (content.length === 0) {
        content.push({ type: "text", text: "" });
      }
      results.unshift({
        toolCallId: part.toolCallId,
        result: {
          isError,
          content,
        },
      });
    }
  }
  return results;
}

/**
 * Maximum characters for the serialized `<conversation_context>` seed block.
 * `agy acp` truncates oversized `<USER_REQUEST>` payloads from the END (~60 KB),
 * which would otherwise chop off recent turns and the latest user message.
 * Keeping the seed compact and recency-biased guarantees the newest turns and
 * current user request are never truncated.
 */
export const DEFAULT_MAX_SEED_CONTEXT_CHARS = 36_000;
const MAX_SEED_MESSAGE_CHARS = 4_000;
const MAX_LATEST_SEED_MESSAGE_CHARS = 16_000;
const MAX_SEED_TOOL_INPUT_CHARS = 800;
const MAX_SEED_TOOL_RESULT_CHARS = 1_500;
const MAX_LATEST_TOOL_RESULT_CHARS = 6_000;

function truncateForSeed(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}... [truncated ${omitted} chars]`;
}

function serializeMessageForSeed(
  msg: LanguageModelV3Message,
  toolResultLimit = MAX_SEED_TOOL_RESULT_CHARS,
  messageCharLimit = MAX_SEED_MESSAGE_CHARS,
): string {
  if (isSystemUpdateMessage(msg)) return "";
  if (msg.role === "user") {
    const text = msg.content
      .map((p) => (p.type === "text" ? p.text : `[file:${p.mediaType}]`))
      .join("\n");
    return `User:\n${truncateForSeed(text, messageCharLimit)}`;
  }
  if (msg.role === "assistant") {
    const text = msg.content
      .map((p) => {
        if (p.type === "text") return truncateForSeed(p.text, messageCharLimit);
        if (p.type === "tool-call") {
          const inputStr = truncateForSeed(JSON.stringify(p.input), MAX_SEED_TOOL_INPUT_CHARS);
          return `[Called tool ${p.toolName}(${inputStr})]`;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
    return text ? `Assistant:\n${text}` : "";
  }
  if (msg.role === "tool") {
    const text = msg.content
      .filter((p) => p.type === "tool-result")
      .map((p) => {
        const outStr = truncateForSeed(JSON.stringify(p.output), toolResultLimit);
        return `[Tool result ${p.toolName}: ${outStr}]`;
      })
      .join("\n");
    return text ? `Tool:\n${text}` : "";
  }
  return "";
}

function buildBoundedTranscript(
  messages: readonly LanguageModelV3Message[],
  maxChars: number,
): string {
  const separator = "\n\n---\n\n";
  const lastIdx = messages.length - 1;
  const serialized = messages
    .map((m, idx) =>
      serializeMessageForSeed(
        m,
        MAX_SEED_TOOL_RESULT_CHARS,
        idx === lastIdx ? MAX_LATEST_SEED_MESSAGE_CHARS : MAX_SEED_MESSAGE_CHARS,
      ),
    )
    .filter(Boolean);
  if (serialized.length === 0) return "";

  const kept: string[] = [];
  let used = 0;
  let omittedCount = 0;

  // Walk newest -> oldest so recent turns are ALWAYS preserved over older turns.
  for (let i = serialized.length - 1; i >= 0; i--) {
    const entry = serialized[i]!;
    const extra = kept.length > 0 ? separator.length : 0;
    if (used + extra + entry.length <= maxChars) {
      kept.unshift(entry);
      used += extra + entry.length;
    } else if (kept.length === 0) {
      // Always include at least the single most recent message (truncated to fit).
      kept.unshift(truncateForSeed(entry, maxChars));
      omittedCount = i;
      break;
    } else {
      omittedCount = i + 1;
      break;
    }
  }

  if (omittedCount > 0) {
    kept.unshift(`[... ${omittedCount} earlier messages omitted to stay within context budget ...]`);
  }

  return kept.join(separator);
}

/**
 * Converts a slice of OpenCode `LanguageModelV3Prompt` messages into ACP prompt blocks.
 * - For a single delta user turn (`continue`), preserves native text/image/audio blocks.
 * - For a multi-message seed (`fresh` / `changed` / `catch-up`), builds a recency-bounded
 *   `<conversation_context>` so `agy acp` never tail-truncates recent turns or the latest user prompt.
 * - For mid-turn rotations ending in `tool` results, separates trailing tool results into
 *   `<latest_tool_results>` with a continuation directive.
 */
export function convertPromptSliceToAcp(
  prompt: LanguageModelV3Prompt,
  startIndex: number,
  maxSeedContextChars = DEFAULT_MAX_SEED_CONTEXT_CHARS,
  extraSystemUpdates?: readonly string[],
): AcpPromptBlock[] {
  const rawSlice = prompt.slice(startIndex);
  const slice = rawSlice.filter((m) => !isSystemUpdateMessage(m));
  const blocks: AcpPromptBlock[] = [];

  // Forward incremental mid-conversation system updates (excluding leading base system messages at index 0).
  const firstNonSystemIdx = prompt.findIndex((m) => m.role !== "system");
  const inlineSystemUpdates: string[] = [];
  if (extraSystemUpdates) {
    for (const u of extraSystemUpdates) {
      if (u.trim().length > 0) inlineSystemUpdates.push(u.trim());
    }
  }
  if (firstNonSystemIdx !== -1) {
    const scanStart = Math.max(startIndex, firstNonSystemIdx);
    for (let i = scanStart; i < prompt.length; i++) {
      const msg = prompt[i]!;
      for (const text of extractSystemUpdateTexts(msg)) {
        if (!inlineSystemUpdates.includes(text)) {
          inlineSystemUpdates.push(text);
        }
      }
    }
  }

  if (inlineSystemUpdates.length > 0) {
    blocks.push({
      type: "text",
      text: `<system-update>\n${inlineSystemUpdates.join("\n\n")}\n</system-update>`,
    });
  }

  if (slice.length === 0) return blocks;
  const last = slice[slice.length - 1]!;

  // If resuming mid-turn after a session rotation, keep trailing tool results explicit at the end.
  let trailingToolsStart = slice.length;
  if (last.role === "tool") {
    while (trailingToolsStart > 0 && slice[trailingToolsStart - 1]!.role === "tool") {
      trailingToolsStart--;
    }
  }

  const prior =
    last.role === "user"
      ? slice.slice(0, -1)
      : last.role === "tool"
        ? slice.slice(0, trailingToolsStart)
        : slice;

  if (prior.length > 0) {
    const transcript = buildBoundedTranscript(prior, maxSeedContextChars);
    if (transcript) {
      blocks.push({
        type: "text",
        text: `<conversation_context>\n${transcript}\n</conversation_context>`,
      });
    }
  }

  if (last.role === "user") {
    for (const part of last.content) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text });
      } else if (part.type === "file") {
        const base64 =
          typeof part.data === "string"
            ? part.data
            : part.data instanceof Uint8Array
              ? Buffer.from(part.data).toString("base64")
              : undefined;
        if (base64 && part.mediaType.startsWith("image/")) {
          blocks.push({ type: "image", data: base64, mimeType: part.mediaType });
        } else if (base64 && part.mediaType.startsWith("audio/")) {
          blocks.push({ type: "audio", data: base64, mimeType: part.mediaType });
        } else if (base64 && part.mediaType === "application/pdf") {
          blocks.push({
            type: "resource",
            resource: {
              uri: `file:///${encodeURIComponent(part.filename ?? "document.pdf")}`,
              mimeType: "application/pdf",
              blob: base64,
            },
          });
        } else {
          blocks.push({ type: "text", text: `[Attached file: ${part.filename ?? part.mediaType}]` });
        }
      }
    }
  } else if (last.role === "tool") {
    const latestTools = slice
      .slice(trailingToolsStart)
      .map((m) => serializeMessageForSeed(m, MAX_LATEST_TOOL_RESULT_CHARS))
      .filter(Boolean)
      .join("\n\n");
    if (latestTools) {
      blocks.push({
        type: "text",
        text: `<latest_tool_results>\n${latestTools}\n</latest_tool_results>\n\nContinue from the latest tool results above to complete the user's most recent request.`,
      });
    }
  }

  return blocks;
}

/**
 * Appends lightweight prompt hints for `toolChoice` (`required` / named tool) and
 * `responseFormat` (`json`) since ACP `session/prompt` does not carry native fields for them.
 */
export function appendTurnConstraints(
  blocks: AcpPromptBlock[],
  constraints: {
    readonly toolChoice?: LanguageModelV3CallOptions["toolChoice"];
    readonly responseFormat?: LanguageModelV3CallOptions["responseFormat"];
  },
): AcpPromptBlock[] {
  const hints: string[] = [];

  if (constraints.toolChoice?.type === "required") {
    hints.push("You MUST invoke at least one available OpenCode tool in this turn.");
  } else if (constraints.toolChoice?.type === "tool") {
    const mcpName = toMcpToolName(constraints.toolChoice.toolName);
    hints.push(
      `You MUST call the OpenCode tool "${constraints.toolChoice.toolName}" (MCP tool "${mcpName}" on server "opencode") in this turn.`,
    );
  }

  if (constraints.responseFormat?.type === "json") {
    const schema = constraints.responseFormat.schema;
    if (schema) {
      hints.push(
        `Respond ONLY with valid JSON matching this JSON Schema (no markdown fences or surrounding prose):\n${JSON.stringify(schema)}`,
      );
    } else {
      hints.push("Respond ONLY with valid JSON (no markdown fences or surrounding prose).");
    }
  }

  if (hints.length === 0) return blocks;
  return [
    ...blocks,
    {
      type: "text",
      text: `<turn_constraints>\n${hints.join("\n")}\n</turn_constraints>`,
    },
  ];
}
