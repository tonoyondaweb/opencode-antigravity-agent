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
  | { readonly kind: "continue"; readonly start: number }
  | { readonly kind: "catch-up"; readonly start: number }
  | { readonly kind: "changed"; readonly start: number };

/**
 * Decides how to synchronize OpenCode's `LanguageModelV3Prompt` with a live `agy acp` session:
 * - `fresh`: No prior synced history (new session).
 * - `continue`: Saved prefix matches 100%, and only new `user` or `tool` messages were appended
 *   (skipping the single assistant reply just produced by this live session when `expectingAssistantReply` is set).
 * - `catch-up`: Saved prefix matches 100%, and intermediate turns from another provider were appended.
 * - `changed`: System prompt changed or saved prefix diverged (compaction, undo, history rewrite) -> rotate session.
 */
export function decideSync(prompt: LanguageModelV3Prompt, record?: SessionHistoryRecord): SyncAction {
  const saved = record?.groups ?? [];
  const current = fingerprintPrompt(prompt);

  if (saved.length === 0) return { kind: "fresh", start: 0 };

  if (record?.systemHash !== undefined) {
    const currentSystemHash = fingerprintSystemPrompt(prompt);
    if (currentSystemHash !== record.systemHash) {
      return { kind: "changed", start: 0 };
    }
  }

  let matched = 0;
  while (matched < saved.length && matched < current.length) {
    if (saved[matched]!.hash !== current[matched]!.hash) break;
    matched++;
  }

  if (matched === 0) return { kind: "fresh", start: 0 };
  if (matched < saved.length) return { kind: "changed", start: 0 };

  let nextGroupIdx = matched;
  if (record?.expectingAssistantReply && current[nextGroupIdx]?.role === "assistant") {
    // This assistant group is the reply this live `agy acp` session already emitted.
    nextGroupIdx++;
  }

  const start = current[nextGroupIdx]?.start ?? prompt.length;
  const appended = current.slice(nextGroupIdx);
  const hasAssistantGap = appended.some((g) => g.role === "assistant");

  return { kind: hasAssistantGap ? "catch-up" : "continue", start };
}
