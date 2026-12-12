import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
import type { AcpPromptUsage, AcpSessionUpdate } from "../acp/types.js";
import type { DispatchedToolCall } from "../mcp/pending.js";

const QUOTA_PATTERN = /^⚠\s*(?:Individual quota reached|Quota exceeded|Rate limit exceeded)/i;

export interface StreamConverterOptions {
  readonly initialUsedTokens?: number;
  /** Number of prior steps already emitted in the same active `session/prompt` turn. */
  readonly priorTurnSteps?: number;
  /** Total output tokens already emitted across prior steps of the same active `session/prompt` turn. */
  readonly priorTurnOutputTokens?: number;
  /** Reasoning tokens already emitted across prior steps of the same active `session/prompt` turn. */
  readonly priorTurnReasoningTokens?: number;
}

export interface StreamConverterState {
  readonly pushUpdate: (update: AcpSessionUpdate) => LanguageModelV3StreamPart[];
  readonly pushToolCall: (call: DispatchedToolCall) => LanguageModelV3StreamPart[];
  readonly finish: (
    stopReason: string,
    calledTools: boolean,
    promptUsage?: AcpPromptUsage,
  ) => LanguageModelV3StreamPart[];
  readonly getLatestContextWindow: () => number | undefined;
  readonly getLatestUsedTokens: () => number;
}

let globalStreamCounter = 0;

export function createStreamConverter(options?: StreamConverterOptions): StreamConverterState {
  const streamPrefix = `agy_${++globalStreamCounter}`;
  let textId: string | undefined;
  let reasoningId: string | undefined;
  let seq = 0;
  const initialUsedTokens =
    typeof options?.initialUsedTokens === "number" && options.initialUsedTokens > 0
      ? options.initialUsedTokens
      : 0;
  const priorTurnSteps =
    typeof options?.priorTurnSteps === "number" && options.priorTurnSteps > 0
      ? options.priorTurnSteps
      : 0;
  const priorTurnOutputTokens =
    typeof options?.priorTurnOutputTokens === "number" && options.priorTurnOutputTokens > 0
      ? options.priorTurnOutputTokens
      : 0;
  const priorTurnReasoningTokens =
    typeof options?.priorTurnReasoningTokens === "number" && options.priorTurnReasoningTokens > 0
      ? options.priorTurnReasoningTokens
      : 0;
  let usedTokens = initialUsedTokens;
  let latestUsageUpdateUsed = 0;
  let contextWindow: number | undefined;
  let fullText = "";
  let textChars = 0;
  let toolCallChars = 0;
  let reasoningChars = 0;

  function closeText(parts: LanguageModelV3StreamPart[]): void {
    if (!textId) return;
    parts.push({ type: "text-end", id: textId });
    textId = undefined;
  }

  function closeReasoning(parts: LanguageModelV3StreamPart[]): void {
    if (!reasoningId) return;
    parts.push({ type: "reasoning-end", id: reasoningId });
    reasoningId = undefined;
  }

  function buildUsage(promptUsage?: AcpPromptUsage): LanguageModelV3Usage {
    const estTextTokens =
      textChars + toolCallChars > 0 ? Math.ceil((textChars + toolCallChars) / 4) : 0;
    const estReasoningTokens = reasoningChars > 0 ? Math.ceil(reasoningChars / 4) : 0;
    const estOutputTotal = estTextTokens + estReasoningTokens;

    if (
      promptUsage &&
      (typeof promptUsage.inputTokens === "number" ||
        typeof promptUsage.cachedReadTokens === "number" ||
        typeof promptUsage.outputTokens === "number")
    ) {
      const rawNoCache = promptUsage.inputTokens ?? 0;
      const rawCacheRead =
        typeof promptUsage.cachedReadTokens === "number" ? promptUsage.cachedReadTokens : undefined;
      const rawCacheWrite =
        typeof promptUsage.cachedWriteTokens === "number" ? promptUsage.cachedWriteTokens : undefined;
      const rawInputTotal = rawNoCache + (rawCacheRead ?? 0) + (rawCacheWrite ?? 0);

      // `agy acp` returns cumulative multi-step `promptUsage` across all internal LLM calls in a
      // `session/prompt` turn, whereas OpenCode treats each assistant step's usage as single-request
      // context occupancy (for compaction + context meter) and sums across steps for session totals.
      // When `promptUsage` is cumulative across a multi-step turn, scale the input breakdown down to
      // the authoritative single-request occupancy (`usage_update.used`) and subtract already-emitted
      // prior-step output so compaction never falsely fires and tokens are not double-counted.
      const occupancyTarget = latestUsageUpdateUsed > 0 ? latestUsageUpdateUsed : initialUsedTokens;
      const isCumulative =
        occupancyTarget > 0 &&
        rawInputTotal > occupancyTarget &&
        (priorTurnSteps > 0 || (latestUsageUpdateUsed > 0 && rawInputTotal > latestUsageUpdateUsed * 1.25));

      if (isCumulative) {
        const scale = occupancyTarget / rawInputTotal;
        const cacheRead =
          rawCacheRead !== undefined ? Math.round(rawCacheRead * scale) : undefined;
        const cacheWrite =
          rawCacheWrite !== undefined
            ? Math.min(occupancyTarget - (cacheRead ?? 0), Math.round(rawCacheWrite * scale))
            : undefined;
        const noCache = Math.max(0, occupancyTarget - (cacheRead ?? 0) - (cacheWrite ?? 0));

        const outputTotal =
          typeof promptUsage.outputTokens === "number"
            ? Math.max(0, promptUsage.outputTokens - priorTurnOutputTokens)
            : estOutputTotal;
        const rawReasoning =
          typeof promptUsage.thoughtTokens === "number" && promptUsage.thoughtTokens > 0
            ? Math.max(0, promptUsage.thoughtTokens - priorTurnReasoningTokens)
            : estReasoningTokens;
        const reasoning = rawReasoning > 0 ? Math.min(outputTotal, rawReasoning) : undefined;
        const textOut = Math.max(0, outputTotal - (reasoning ?? 0));

        usedTokens = occupancyTarget + Math.min(textOut, estTextTokens);

        return {
          inputTokens: {
            total: occupancyTarget,
            noCache,
            cacheRead,
            cacheWrite,
          },
          outputTokens: {
            total: outputTotal,
            text: textOut > 0 ? textOut : undefined,
            reasoning,
          },
        };
      }

      if (typeof promptUsage.totalTokens === "number" && promptUsage.totalTokens > 0) {
        usedTokens = promptUsage.totalTokens;
      } else if (rawInputTotal > 0) {
        usedTokens = rawInputTotal;
      }

      const outputTotal = promptUsage.outputTokens ?? estOutputTotal;
      const reasoning =
        typeof promptUsage.thoughtTokens === "number" && promptUsage.thoughtTokens > 0
          ? promptUsage.thoughtTokens
          : estReasoningTokens > 0
            ? estReasoningTokens
            : undefined;
      const textOut = Math.max(0, outputTotal - (reasoning ?? 0));

      return {
        inputTokens: {
          total: rawInputTotal,
          noCache: rawNoCache,
          cacheRead: rawCacheRead,
          cacheWrite: rawCacheWrite,
        },
        outputTokens: {
          total: outputTotal,
          text: textOut > 0 ? textOut : undefined,
          reasoning,
        },
      };
    }

    // Intermediate `tool-calls` step (or fallback without `promptUsage`): attribute the prior
    // cached prefix (`initialUsedTokens`) to `cacheRead` and only the newly added delta to
    // `noCache` so total context occupancy stays exact while avoiding massive fake uncached inflation.
    const cacheRead =
      initialUsedTokens > 0 && usedTokens > 0 ? Math.min(initialUsedTokens, usedTokens) : undefined;
    const noCache = cacheRead !== undefined ? Math.max(0, usedTokens - cacheRead) : usedTokens;

    return {
      inputTokens: {
        total: usedTokens,
        noCache,
        cacheRead,
        cacheWrite: undefined,
      },
      outputTokens: {
        total: estOutputTotal,
        text: estTextTokens > 0 ? estTextTokens : undefined,
        reasoning: estReasoningTokens > 0 ? estReasoningTokens : undefined,
      },
    };
  }

  return {
    pushUpdate(update: AcpSessionUpdate): LanguageModelV3StreamPart[] {
      const parts: LanguageModelV3StreamPart[] = [];

      if (update.sessionUpdate === "usage_update") {
        if (typeof update.used === "number") {
          usedTokens = update.used;
          if (update.used > 0) latestUsageUpdateUsed = update.used;
        }
        if (typeof update.size === "number" && update.size > 0) contextWindow = update.size;
        return parts;
      }

      if (update.sessionUpdate === "agent_thought_chunk") {
        const content = update.content as { text?: string } | undefined;
        const delta = content?.text ?? "";
        if (!delta) return parts;
        reasoningChars += delta.length;
        closeText(parts);
        if (!reasoningId) {
          reasoningId = `${streamPrefix}_r_${++seq}`;
          parts.push({ type: "reasoning-start", id: reasoningId });
        }
        parts.push({ type: "reasoning-delta", id: reasoningId, delta });
        return parts;
      }

      if (update.sessionUpdate === "agent_message_chunk") {
        const content = update.content as { text?: string } | undefined;
        const delta = content?.text ?? "";
        if (!delta) return parts;
        fullText += delta;
        textChars += delta.length;
        closeReasoning(parts);
        if (!textId) {
          textId = `${streamPrefix}_t_${++seq}`;
          parts.push({ type: "text-start", id: textId });
        }
        parts.push({ type: "text-delta", id: textId, delta });
        return parts;
      }

      return parts;
    },

    pushToolCall(call: DispatchedToolCall): LanguageModelV3StreamPart[] {
      const parts: LanguageModelV3StreamPart[] = [];
      toolCallChars += call.toolName.length + call.input.length;
      closeReasoning(parts);
      closeText(parts);
      parts.push({
        type: "tool-call",
        toolCallId: call.callId,
        toolName: call.toolName,
        input: call.input,
      });
      return parts;
    },

    finish(
      stopReason: string,
      calledTools: boolean,
      promptUsage?: AcpPromptUsage,
    ): LanguageModelV3StreamPart[] {
      const parts: LanguageModelV3StreamPart[] = [];
      closeReasoning(parts);
      closeText(parts);

      // Live probe verified that `agy acp` emits quota exhaustion as assistant text with `end_turn`.
      if (!calledTools && QUOTA_PATTERN.test(fullText.trim())) {
        parts.push({
          type: "error",
          error: new Error(fullText.trim()),
        });
      }

      const unified = calledTools
        ? "tool-calls"
        : stopReason === "max_tokens"
          ? "length"
          : "stop";

      parts.push({
        type: "finish",
        usage: buildUsage(promptUsage),
        finishReason: { unified, raw: stopReason },
      });

      return parts;
    },

    getLatestContextWindow: () => contextWindow,
    getLatestUsedTokens: () => usedTokens,
  };
}
