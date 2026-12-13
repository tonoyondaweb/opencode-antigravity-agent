import { describe, expect, test } from "bun:test";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  appendTurnConstraints,
  convertPromptSliceToAcp,
  DEFAULT_MAX_SEED_CONTEXT_CHARS,
  extractSystemPrompt,
  extractSystemUpdatesAfterTrailingTools,
  extractSystemUpdatesSince,
  extractTrailingToolResults,
} from "../src/language-model/convert-prompt.js";

function userMsg(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistantMsg(text: string): LanguageModelV3Prompt[number] {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function toolMsg(toolName: string, text: string): LanguageModelV3Prompt[number] {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "tc_1",
        toolName,
        output: { type: "text", value: text },
      },
    ],
  };
}

describe("convertPromptSliceToAcp", () => {
  test("bounds oversized seed history by omitting oldest turns and preserving newest turns + latest user prompt", () => {
    const prompt: LanguageModelV3Prompt = [
      userMsg("OLD_TURN_1: identify gaps and ToS"),
      assistantMsg("OLD_REPLY_1"),
      toolMsg("execute", "X".repeat(120_000)),
      toolMsg("execute", "Y".repeat(120_000)),
      userMsg("RECENT_TURN_5: park ToS and fix gaps"),
      assistantMsg("RECENT_REPLY_5: implementation plan"),
      userMsg("LATEST_USER_REQUEST: fix the UI bug ASAP"),
    ];

    const blocks = convertPromptSliceToAcp(prompt, 0, 12_000);
    expect(blocks.length).toBe(2);

    const ctxBlock = blocks[0]!;
    const userBlock = blocks[1]!;
    expect(ctxBlock.type).toBe("text");
    expect(userBlock.type).toBe("text");

    if (ctxBlock.type === "text" && userBlock.type === "text") {
      // Context stays tightly bounded so agy acp never tail-truncates <USER_REQUEST>.
      expect(ctxBlock.text.length).toBeLessThan(12_500);
      // Recent turns are preserved verbatim.
      expect(ctxBlock.text).toContain("RECENT_TURN_5: park ToS and fix gaps");
      expect(ctxBlock.text).toContain("RECENT_REPLY_5: implementation plan");
      // Latest user prompt is always delivered intact as its own trailing block.
      expect(userBlock.text).toBe("LATEST_USER_REQUEST: fix the UI bug ASAP");
    }
  });

  test("handles mid-turn rotation ending on tool results with explicit <latest_tool_results> block", () => {
    const prompt: LanguageModelV3Prompt = [
      userMsg("OLD_TURN_1"),
      toolMsg("execute", "A".repeat(80_000)),
      userMsg("CURRENT_TASK: implement all fixes and build"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_9", toolName: "execute", input: { code: "bun run build" } }],
      },
      toolMsg("execute", "build succeeded with 0 errors"),
    ];

    const blocks = convertPromptSliceToAcp(prompt, 0, DEFAULT_MAX_SEED_CONTEXT_CHARS);
    expect(blocks.length).toBe(2);
    expect(blocks[0]!.type).toBe("text");
    expect(blocks[1]!.type).toBe("text");

    if (blocks[0]!.type === "text" && blocks[1]!.type === "text") {
      expect(blocks[0]!.text).toContain("CURRENT_TASK: implement all fixes and build");
      expect(blocks[1]!.text).toContain("<latest_tool_results>");
      expect(blocks[1]!.text).toContain("build succeeded with 0 errors");
      expect(blocks[1]!.text).toContain("Continue from the latest tool results above");
    }
  });

  test("extracts only leading base system prompt and forwards mid-conversation system updates as <system-update>", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "Base system prompt" },
      userMsg("Turn 1"),
      assistantMsg("Reply 1"),
      { role: "system", content: "Catalog updated: added tool foo" },
      userMsg("Turn 2"),
    ];

    expect(extractSystemPrompt(prompt)).toBe("Base system prompt");
    expect(extractSystemUpdatesSince(prompt, 3)).toEqual(["Catalog updated: added tool foo"]);

    const blocks = convertPromptSliceToAcp(prompt, 3);
    expect(blocks.length).toBe(2);
    expect(blocks[0]).toEqual({
      type: "text",
      text: "<system-update>\nCatalog updated: added tool foo\n</system-update>",
    });
    expect(blocks[1]).toEqual({ type: "text", text: "Turn 2" });
  });

  test("extractTrailingToolResults skips trailing/interleaved system messages and captures trailing system updates", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "Base" },
      userMsg("Run tool"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_1", toolName: "execute", input: {} }],
      },
      toolMsg("execute", "ok"),
      { role: "system", content: "Tab switched to docs" },
    ];

    const results = extractTrailingToolResults(prompt);
    expect(results.length).toBe(1);
    expect(results[0]!.toolCallId).toBe("tc_1");
    expect(extractSystemUpdatesAfterTrailingTools(prompt)).toEqual(["Tab switched to docs"]);
  });

  test("extractTrailingToolResults skips OpenCode role:'user' <system-update> notices (trailing & interleaved) without skipping real user messages", () => {
    const promptWithUserSysUpdate: LanguageModelV3Prompt = [
      { role: "system", content: "Base" },
      userMsg("Run two tools"),
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "tc_1", toolName: "execute", input: {} },
          { type: "tool-call", toolCallId: "tc_2", toolName: "execute", input: {} },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "tc_1", toolName: "execute", output: { type: "text", value: "first" } }],
      },
      userMsg("<system-update>\nCode Mode catalog updated: browser removed\n</system-update>"),
      {
        role: "tool",
        content: [{ type: "tool-result", toolCallId: "tc_2", toolName: "execute", output: { type: "text", value: "second" } }],
      },
      userMsg("<system-update>\nCode Mode catalog updated: browser added\n</system-update>"),
    ];

    const results = extractTrailingToolResults(promptWithUserSysUpdate);
    expect(results.map((r) => r.toolCallId)).toEqual(["tc_1", "tc_2"]);
    expect(extractSystemUpdatesAfterTrailingTools(promptWithUserSysUpdate)).toEqual([
      "Code Mode catalog updated: browser removed",
      "Code Mode catalog updated: browser added",
    ]);

    // A genuine user interruption mentioning <system-update> MUST still return [] so we cancel & rotate.
    const interruptedPrompt: LanguageModelV3Prompt = [
      { role: "system", content: "Base" },
      userMsg("Run tool"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "tc_1", toolName: "execute", input: {} }],
      },
      toolMsg("execute", "ok"),
      userMsg("Stop! Why did <system-update>foo</system-update> happen?"),
    ];
    expect(extractTrailingToolResults(interruptedPrompt)).toEqual([]);
  });

  test("convertPromptSliceToAcp forwards role:'user' <system-update> cleanly without double-wrapping", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "Base system prompt" },
      userMsg("Turn 1"),
      assistantMsg("Reply 1"),
      userMsg("<system-update>\nCode Mode catalog updated.\n</system-update>"),
      userMsg("Turn 2"),
    ];

    expect(extractSystemUpdatesSince(prompt, 3)).toEqual(["Code Mode catalog updated."]);
    const blocks = convertPromptSliceToAcp(prompt, 3);
    expect(blocks).toEqual([
      { type: "text", text: "<system-update>\nCode Mode catalog updated.\n</system-update>" },
      { type: "text", text: "Turn 2" },
    ]);
  });

  test("preserves a large latest message (e.g. compaction summary) up to 16k chars while capping older turns at 4k", () => {
    const oldBig = "O".repeat(6_000);
    const latestSummary = "S".repeat(10_000);
    const prompt: LanguageModelV3Prompt = [
      userMsg("older question"),
      assistantMsg(oldBig),
      assistantMsg(latestSummary),
      userMsg("continue from summary"),
    ];
    const blocks = convertPromptSliceToAcp(prompt, 0, DEFAULT_MAX_SEED_CONTEXT_CHARS);
    const ctxText = blocks[0]?.type === "text" ? blocks[0].text : "";
    expect(ctxText).toContain("... [truncated 2000 chars]");
    expect(ctxText).toContain(latestSummary);
    expect(blocks[1]).toEqual({ type: "text", text: "continue from summary" });
  });

  test("extractTrailingToolResults preserves multimodal image/audio blocks and appendTurnConstraints adds toolChoice/JSON constraints", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "read",
            output: {
              type: "content",
              value: [
                { type: "text", text: "Attached screenshot" },
                { type: "image-data", data: "iVBORw0KGgo=", mediaType: "image/png" },
                { type: "file-data", data: "SUQz", mediaType: "audio/mpeg" },
              ],
            },
          },
        ],
      },
    ];
    expect(extractTrailingToolResults(prompt)).toEqual([
      {
        toolCallId: "tc_1",
        result: {
          isError: false,
          content: [
            { type: "text", text: "Attached screenshot" },
            { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
            { type: "audio", data: "SUQz", mimeType: "audio/mpeg" },
          ],
        },
      },
    ]);

    const constrained = appendTurnConstraints([{ type: "text", text: "hi" }], {
      toolChoice: { type: "tool", toolName: "execute" },
      responseFormat: { type: "json", schema: { type: "object", properties: { ok: { type: "boolean" } } } },
    });
    expect(constrained.length).toBe(2);
    expect(constrained[1]?.type === "text" ? constrained[1].text : "").toContain("opencode_execute");
    expect(constrained[1]?.type === "text" ? constrained[1].text : "").toContain("valid JSON");
  });
});
