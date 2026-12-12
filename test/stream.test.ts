import { describe, expect, test } from "bun:test";
import { createStreamConverter } from "../src/language-model/convert-stream.js";

describe("createStreamConverter", () => {
  test("converts thoughts, text chunks, usage_update, and finish cleanly", () => {
    const conv = createStreamConverter();

    const p1 = conv.pushUpdate({ sessionUpdate: "usage_update", used: 4200, size: 1_048_576 });
    expect(p1).toEqual([]);
    expect(conv.getLatestContextWindow()).toBe(1_048_576);

    const p2 = conv.pushUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "thinking..." } });
    expect(p2.map((p) => p.type)).toEqual(["reasoning-start", "reasoning-delta"]);

    const p3 = conv.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "Hello!" } });
    expect(p3.map((p) => p.type)).toEqual(["reasoning-end", "text-start", "text-delta"]);

    const fin = conv.finish("end_turn", false);
    expect(fin.map((p) => p.type)).toEqual(["text-end", "finish"]);
    const finishPart = fin.find((p) => p.type === "finish");
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.inputTokens.total : 0).toBe(4200);
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.outputTokens.reasoning : 0).toBe(3);
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.outputTokens.text : 0).toBe(2);
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.outputTokens.total : 0).toBe(5);
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.inputTokens.noCache : 0).toBe(4200);
  });

  test("emits globally unique text and reasoning IDs across separate turns/steps", () => {
    const conv1 = createStreamConverter();
    const conv2 = createStreamConverter();

    const r1 = conv1.pushUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "a" } });
    const t1 = conv1.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "hi" } });
    const r2 = conv2.pushUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "b" } });
    const t2 = conv2.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "yo" } });

    const rId1 = r1.find((p) => p.type === "reasoning-start")?.id;
    const rId2 = r2.find((p) => p.type === "reasoning-start")?.id;
    const tId1 = t1.find((p) => p.type === "text-start")?.id;
    const tId2 = t2.find((p) => p.type === "text-start")?.id;

    expect(rId1).toBeDefined();
    expect(rId2).toBeDefined();
    expect(rId1).not.toBe(rId2);
    expect(tId1).toBeDefined();
    expect(tId2).toBeDefined();
    expect(tId1).not.toBe(tId2);
  });

  test("maps quota exhaustion text into an error stream part", () => {
    const conv = createStreamConverter();
    conv.pushUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { text: "⚠ Individual quota reached. Please upgrade your subscription." },
    });

    const fin = conv.finish("end_turn", false);
    expect(fin.some((p) => p.type === "error")).toBe(true);
  });

  test("prefers authoritative promptUsage with cacheRead, cacheWrite, and thoughtTokens when provided", () => {
    const conv = createStreamConverter();
    conv.pushUpdate({ sessionUpdate: "usage_update", used: 12_000, size: 1_048_576 });
    conv.pushUpdate({ sessionUpdate: "agent_thought_chunk", content: { text: "let me think" } });
    conv.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "Done." } });

    const fin = conv.finish("end_turn", false, {
      inputTokens: 800,
      cachedReadTokens: 11_200,
      cachedWriteTokens: 400,
      outputTokens: 150,
      thoughtTokens: 90,
      totalTokens: 12_550,
    });
    const finishPart = fin.find((p) => p.type === "finish");
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage : undefined).toEqual({
      inputTokens: {
        total: 12_400,
        noCache: 800,
        cacheRead: 11_200,
        cacheWrite: 400,
      },
      outputTokens: {
        total: 150,
        text: 60,
        reasoning: 90,
      },
    });
    expect(conv.getLatestUsedTokens()).toBe(12_550);
  });

  test("carries initialUsedTokens and counts toolCallChars on mid-turn tool steps", () => {
    const conv = createStreamConverter({ initialUsedTokens: 9500 });
    conv.pushToolCall({
      toolCallId: "tc_1",
      toolName: "execute",
      input: JSON.stringify({ code: "return 42;" }),
    });

    const fin = conv.finish("end_turn", true);
    const finishPart = fin.find((p) => p.type === "finish");
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.inputTokens.total : 0).toBe(9500);
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.inputTokens.cacheRead : 0).toBe(9500);
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.inputTokens.noCache : -1).toBe(0);
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.outputTokens.text : 0).toBeGreaterThan(0);
    expect(finishPart && finishPart.type === "finish" ? finishPart.finishReason.unified : undefined).toBe("tool-calls");
  });

  test("splits warm mid-turn tool-calls step into cached prefix + uncached delta", () => {
    const conv = createStreamConverter({ initialUsedTokens: 36_225 });
    conv.pushUpdate({ sessionUpdate: "usage_update", used: 37_736, size: 1_048_576 });
    conv.pushToolCall({
      toolCallId: "tc_1",
      toolName: "execute",
      input: JSON.stringify({ code: "return 1;" }),
    });

    const fin = conv.finish("tool-calls", true);
    const finishPart = fin.find((p) => p.type === "finish");
    expect(finishPart && finishPart.type === "finish" ? finishPart.usage.inputTokens : undefined).toEqual({
      total: 37_736,
      noCache: 1_511,
      cacheRead: 36_225,
      cacheWrite: undefined,
    });
  });

  test("scales cumulative multi-step promptUsage down to single-request occupancy to prevent false compaction and double-counting", () => {
    // Reproduces real 25-step turn: usage_update.used = 115_000 while agy promptUsage sums all 25 steps (~1.85M).
    const conv = createStreamConverter({
      initialUsedTokens: 113_753,
      priorTurnSteps: 24,
      priorTurnOutputTokens: 21_000,
      priorTurnReasoningTokens: 9_000,
    });
    conv.pushUpdate({ sessionUpdate: "usage_update", used: 115_000, size: 1_048_576 });
    conv.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "All done." } });

    const fin = conv.finish("end_turn", false, {
      inputTokens: 97_611,
      cachedReadTokens: 1_751_073,
      outputTokens: 33_927,
      thoughtTokens: 14_521,
      totalTokens: 1_882_611,
    });
    const finishPart = fin.find((p) => p.type === "finish");
    expect(finishPart?.type).toBe("finish");
    if (finishPart && finishPart.type === "finish") {
      // Single-request occupancy stays at 115_000 (not 1_848_684), preventing false compaction.
      expect(finishPart.usage.inputTokens.total).toBe(115_000);
      expect(finishPart.usage.inputTokens.cacheRead).toBe(Math.round(1_751_073 * (115_000 / 1_848_684)));
      expect(finishPart.usage.inputTokens.noCache).toBe(
        115_000 - Math.round(1_751_073 * (115_000 / 1_848_684)),
      );
      // Output & reasoning subtract what steps 1..24 already emitted.
      expect(finishPart.usage.outputTokens.total).toBe(12_927);
      expect(finishPart.usage.outputTokens.reasoning).toBe(5_521);
      expect(finishPart.usage.outputTokens.text).toBe(7_406);
    }
    // lastUsedTokens stays at occupancy + final step visible text (NEVER poisoned by 1_882_611
    // or inflated by reasoning / prior-step output already reflected in usage_update.used).
    expect(conv.getLatestUsedTokens()).toBe(115_000 + Math.ceil("All done.".length / 4));
  });

  test("detects cumulative promptUsage even on a single OpenCode step with internal agy retries", () => {
    const conv = createStreamConverter({ initialUsedTokens: 10_000, priorTurnSteps: 0 });
    conv.pushUpdate({ sessionUpdate: "usage_update", used: 20_000, size: 1_048_576 });
    conv.pushUpdate({ sessionUpdate: "agent_message_chunk", content: { text: "Final reply text." } });

    const fin = conv.finish("end_turn", false, {
      inputTokens: 10_000,
      cachedReadTokens: 70_000,
      outputTokens: 500,
      totalTokens: 80_500,
    });
    const finishPart = fin.find((p) => p.type === "finish");
    expect(finishPart?.type).toBe("finish");
    if (finishPart && finishPart.type === "finish") {
      expect(finishPart.usage.inputTokens.total).toBe(20_000);
      expect(finishPart.usage.inputTokens.cacheRead).toBe(17_500);
      expect(finishPart.usage.inputTokens.noCache).toBe(2_500);
    }
    expect(conv.getLatestUsedTokens()).toBe(20_000 + Math.ceil("Final reply text.".length / 4));
  });
});
