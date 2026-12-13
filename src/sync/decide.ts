import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { fingerprintPrompt, fingerprintSystemPrompt, type PromptGroup } from "./fingerprint.js";

export interface TurnCheckpoint {
  /** Total matched prompt groups through (and including) the assistant turn at `messageId`. */
  readonly groupCount: number;
  /** Step-keyed ACP `messageId` (e.g. `"step-1"`) valid for `_meta.jetbrains.air.fork`. */
  readonly messageId: string;
}

export interface SessionHistoryRecord {
  readonly groups: readonly PromptGroup[];
  readonly systemHash?: string;
  /**
   * True when the saved prompt ended on a user/tool message and the live `agy acp`
   * session just produced an assistant reply (which was not yet in `req.prompt` when
   * saved, but will appear as the first appended assistant group on the next turn).
   */
  readonly expectingAssistantReply?: boolean;
  /** Confirmed per-turn ACP `messageId` checkpoints aligned to `groups.slice(0, groupCount)`. */
  readonly checkpoints?: readonly TurnCheckpoint[];
  /**
   * Checkpoint for the assistant reply just emitted by `agy acp` (whose assistant group
   * appears at index `groups.length` on the next turn, giving `groupCount = groups.length + 1`).
   */
  readonly pendingCheckpoint?: TurnCheckpoint;
}

export type SyncAction =
  | { readonly kind: "fresh"; readonly start: number }
  | { readonly kind: "continue"; readonly start: number; readonly systemChanged?: boolean }
  | { readonly kind: "catch-up"; readonly start: number; readonly systemChanged?: boolean }
  | {
      readonly kind: "rewind";
      readonly start: number;
      readonly forkMessageId: string;
      readonly checkpointGroupCount: number;
      readonly systemChanged?: boolean;
    }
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
 * - `rewind`: Saved prefix partially matched (e.g. undo/revert/edit), and a recorded per-turn ACP `messageId`
 *   checkpoint covers a matching prefix boundary so `session/fork` (`_meta.jetbrains.air.fork`) can branch
 *   natively without flattening history into `<conversation_context>`.
 * - `changed`: Saved conversation prefix diverged without a usable rewind checkpoint -> rotate session.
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
  if (matched < saved.length) {
    // Check if we have a recorded per-turn ACP messageId checkpoint within the matched prefix
    // so undo/revert/edit can branch natively via `session/fork` (`_meta.jetbrains.air.fork`).
    const checkpoints = record?.checkpoints ?? [];
    let best: TurnCheckpoint | undefined;
    for (const cp of checkpoints) {
      if (
        cp.groupCount > 0 &&
        cp.groupCount <= matched &&
        cp.groupCount < current.length &&
        cp.messageId.length > 0 &&
        (!best || cp.groupCount > best.groupCount)
      ) {
        best = cp;
      }
    }
    if (best) {
      return {
        kind: "rewind",
        start: current[best.groupCount]!.start,
        forkMessageId: best.messageId,
        checkpointGroupCount: best.groupCount,
        ...(systemChanged ? { systemChanged: true } : {}),
      };
    }
    return { kind: "changed", start: 0 };
  }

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

/**
 * Truncates a `SessionHistoryRecord` back to a confirmed `checkpointGroupCount` after a
 * native per-turn `session/fork` rewind so subsequent `decideSync` and checkpoint promotion
 * operate cleanly on the forked trajectory.
 */
export function truncateHistoryToCheckpoint(
  record: SessionHistoryRecord,
  checkpointGroupCount: number,
): SessionHistoryRecord {
  const checkpoints = (record.checkpoints ?? []).filter((cp) => cp.groupCount <= checkpointGroupCount);
  return {
    groups: record.groups.slice(0, checkpointGroupCount),
    systemHash: record.systemHash,
    expectingAssistantReply: false,
    ...(checkpoints.length > 0 ? { checkpoints } : {}),
  };
}

/**
 * Builds the next `SessionHistoryRecord` after a prompt turn completes:
 * - Carries forward confirmed checkpoints whose prefix groups still match.
 * - Promotes `prevRecord.pendingCheckpoint` once OpenCode appends that assistant reply.
 * - Records a new `pendingCheckpoint` when `expectingAssistantReply` and `lastTurnMessageId` are set.
 */
export function buildSessionHistoryRecord(
  prompt: LanguageModelV3Prompt,
  prevRecord: SessionHistoryRecord | undefined,
  options: {
    readonly expectingAssistantReply: boolean;
    readonly lastTurnMessageId?: string;
  },
): SessionHistoryRecord {
  const groups = fingerprintPrompt(prompt);
  const systemHash = fingerprintSystemPrompt(prompt);
  const prevGroups = prevRecord?.groups ?? [];

  let matchedPrev = 0;
  while (
    matchedPrev < prevGroups.length &&
    matchedPrev < groups.length &&
    prevGroups[matchedPrev]!.role === groups[matchedPrev]!.role &&
    prevGroups[matchedPrev]!.hash === groups[matchedPrev]!.hash
  ) {
    matchedPrev++;
  }

  const checkpointByCount = new Map<number, string>();
  if (prevRecord?.checkpoints) {
    for (const cp of prevRecord.checkpoints) {
      if (cp.groupCount > 0 && cp.groupCount <= matchedPrev && cp.messageId.length > 0) {
        checkpointByCount.set(cp.groupCount, cp.messageId);
      }
    }
  }

  const pending = prevRecord?.pendingCheckpoint;
  if (
    pending &&
    prevRecord?.expectingAssistantReply &&
    matchedPrev >= prevGroups.length &&
    pending.groupCount === prevGroups.length + 1 &&
    groups.length >= pending.groupCount &&
    groups[pending.groupCount - 1]!.role === "assistant" &&
    pending.messageId.length > 0
  ) {
    checkpointByCount.set(pending.groupCount, pending.messageId);
  }

  const checkpoints: TurnCheckpoint[] = [...checkpointByCount.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([groupCount, messageId]) => ({ groupCount, messageId }));

  const nextPending: TurnCheckpoint | undefined =
    options.expectingAssistantReply && options.lastTurnMessageId
      ? { groupCount: groups.length + 1, messageId: options.lastTurnMessageId }
      : undefined;

  return {
    groups,
    systemHash,
    expectingAssistantReply: options.expectingAssistantReply,
    ...(checkpoints.length > 0 ? { checkpoints } : {}),
    ...(nextPending ? { pendingCheckpoint: nextPending } : {}),
  };
}
