import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { fingerprintPrompt, fingerprintSystemPrompt, type PromptGroup } from "./fingerprint.js";

export interface SessionHistoryRecord {
  readonly groups: readonly PromptGroup[];
  readonly systemHash?: string;
  /**
   * True when the saved prompt ended on a user/tool message and the live `agy acp`
   * session just produced an assistant reply (which was not yet in `req.prompt` when
   * saved, but will appear as the first appended assistant group on the next turn).
   */
  readonly expectingAssistantReply?: boolean;
}

export type SyncAction =
  | { readonly kind: "fresh"; readonly start: number }
  | { readonly kind: "continue"; readonly start: number; readonly systemChanged?: boolean }
  | { readonly kind: "catch-up"; readonly start: number; readonly systemChanged?: boolean }
  | { readonly kind: "changed"; readonly start: number };

/**
 * Decides how to synchronize OpenCode's `LanguageModelV3Prompt` with a live `agy acp` session:
 * - `fresh`: No prior synced history (new session).
 * - `continue`: Saved prefix matches 100%, and only new `user` or `tool` messages were appended
 *   (skipping the single assistant reply just produced by this live session when `expectingAssistantReply` is set).
 *   When `systemChanged` is true, the leading base system prompt changed (e.g. `build` <-> `plan`) while the
 *   conversation history remained intact, so the caller can deliver the updated instructions incrementally
 *   without rotating the warm ACP session or invalidating its KV cache.
 * - `catch-up`: Saved prefix matches 100%, and intermediate turns from another provider were appended.
 * - `changed`: Saved conversation prefix diverged (compaction, undo, history rewrite) -> rotate session.
 */
export function decideSync(prompt: LanguageModelV3Prompt, record?: SessionHistoryRecord): SyncAction {
  const saved = record?.groups ?? [];
  const current = fingerprintPrompt(prompt);

  if (saved.length === 0) return { kind: "fresh", start: 0 };

  const systemChanged =
    record?.systemHash !== undefined && fingerprintSystemPrompt(prompt) !== record.systemHash;

  let matched = 0;
  while (
    matched < saved.length &&
    matched < current.length &&
    saved[matched]!.role === current[matched]!.role &&
    saved[matched]!.hash === current[matched]!.hash
  ) {
    matched++;
  }

  if (matched === 0) return { kind: "fresh", start: 0 };
  if (matched < saved.length) return { kind: "changed", start: 0 };

  // All saved groups matched! Check what was appended after them.
  let nextIdx = matched;

  // When the live `agy acp` session itself produced the reply to the previous turn,
  // OpenCode includes that assistant message as the first appended group on the next turn.
  // Skip it so we don't replay Antigravity's own reply back as a foreign-provider catch-up.
  if (
    record?.expectingAssistantReply &&
    nextIdx < current.length &&
    current[nextIdx]!.role === "assistant"
  ) {
    nextIdx++;
  }

  if (nextIdx >= current.length) {
    // Nothing new appended (e.g. retry of the exact last message).
    const last = current[current.length - 1]!;
    return {
      kind: "continue",
      start: last.start,
      ...(systemChanged ? { systemChanged: true } : {}),
    };
  }

  const appended = current.slice(nextIdx);
  const start = appended[0]!.start;

  // If any remaining appended group is an assistant turn, another provider answered in between.
  if (appended.some((g) => g.role === "assistant")) {
    return {
      kind: "catch-up",
      start,
      ...(systemChanged ? { systemChanged: true } : {}),
    };
  }

  return {
    kind: "continue",
    start,
    ...(systemChanged ? { systemChanged: true } : {}),
  };
}
