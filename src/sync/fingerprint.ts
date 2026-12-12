import crypto from "node:crypto";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { isSystemUpdateMessage } from "../language-model/convert-prompt.js";

export interface PromptGroup {
  readonly role: "user" | "assistant" | "tool";
  readonly start: number;
  readonly end: number;
  readonly hash: string;
}

function stableHash(value: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

/**
 * Computes a deterministic hash of the leading base system prompt messages (before the
 * first non-system conversation message). Mid-conversation incremental `system` updates
 * (e.g. Code Mode catalog updates or browser tab notifications) are excluded so they can
 * be forwarded append-only without killing the live `agy acp` session and KV cache.
 */
export function fingerprintSystemPrompt(prompt: LanguageModelV3Prompt): string | undefined {
  const parts: string[] = [];
  for (const msg of prompt) {
    if (msg.role !== "system") break;
    if (msg.content.trim().length > 0) {
      parts.push(msg.content);
    }
  }
  return parts.length > 0 ? stableHash(parts) : undefined;
}

/**
 * Groups consecutive non-system messages of the same role and computes a deterministic hash
 * per group. Used by `SyncDecision` to detect whether OpenCode's history prefix still matches
 * the live `agy acp` session, or whether compaction / undo / cross-provider switch happened.
 */
export function fingerprintPrompt(prompt: LanguageModelV3Prompt): PromptGroup[] {
  const groups: PromptGroup[] = [];
  let i = 0;

  while (i < prompt.length) {
    const msg = prompt[i]!;
    if (isSystemUpdateMessage(msg)) {
      i++;
      continue;
    }

    const role = msg.role as "user" | "assistant" | "tool";
    const start = i;
    while (i < prompt.length && !isSystemUpdateMessage(prompt[i]!) && prompt[i]!.role === role) {
      i++;
    }
    const slice = prompt.slice(start, i);
    groups.push({
      role,
      start,
      end: i,
      hash: stableHash(slice),
    });
  }

  return groups;
}
