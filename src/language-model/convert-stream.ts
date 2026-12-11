import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
import type { AcpSessionUpdate } from "../acp/types.js";
import type { DispatchedToolCall } from "../mcp/pending.js";

const QUOTA_PATTERN = /^⚠\s*(?:Individual quota reached|Quota exceeded|Rate limit exceeded)/i;

export interface StreamConverterState {
  readonly pushUpdate: (update: AcpSessionUpdate) => LanguageModelV3StreamPart[];
  readonly pushToolCall: (call: DispatchedToolCall) => LanguageModelV3StreamPart[];
  readonly finish: (stopReason: string, calledTools: boolean) => LanguageModelV3StreamPart[];
  readonly getLatestContextWindow: () => number | undefined;
}

let globalStreamCounter = 0;

export function createStreamConverter(): StreamConverterState {
  const streamPrefix = `agy_${++globalStreamCounter}`;
  let textId: string | undefined;
  let reasoningId: string | undefined;
  let seq = 0;
  let usedTokens = 0;
  let contextWindow: number | undefined;
  let fullText = "";
  let textChars = 0;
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

  function buildUsage(): LanguageModelV3Usage {
    const estTextTokens = textChars > 0 ? Math.ceil(textChars / 4) : 0;
    const estReasoningTokens = reasoningChars > 0 ? Math.ceil(reasoningChars / 4) : 0;
    const estOutputTotal = estTextTokens + estReasoningTokens;
    return {
      inputTokens: {
        total: usedTokens,
        // OpenCode derives recorded input tokens from noCache+cacheRead+cacheWrite;
        // leaving noCache undefined records input=0 and breaks compaction accounting.
        // agy acp exposes no cache split, so report all used tokens as noCache.
        noCache: usedTokens,
        cacheRead: undefined,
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
        if (typeof update.used === "number") usedTokens = update.used;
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

    finish(stopReason: string, calledTools: boolean): LanguageModelV3StreamPart[] {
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
        usage: buildUsage(),
        finishReason: { unified, raw: stopReason },
      });

      return parts;
    },

    getLatestContextWindow: () => contextWindow,
  };
}
