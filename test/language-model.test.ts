import { describe, expect, test } from "bun:test";
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider";
import { appendTurnConstraints, extractTrailingToolResults } from "../src/language-model/convert-prompt.js";
import { AntigravityLanguageModel } from "../src/language-model/model.js";
import type { RunTurnRequest, SessionManager } from "../src/sessions.js";

const readTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "read",
  description: "Read a file",
  inputSchema: { type: "object", properties: {} },
};

const editTool: LanguageModelV3FunctionTool = {
  type: "function",
  name: "edit",
  description: "Edit a file",
  inputSchema: { type: "object", properties: {} },
};

describe("AntigravityLanguageModel & prompt conversion", () => {
  test("doGenerate collects streaming reasoning, text, tool-calls, and usage", async () => {
    let capturedReq: RunTurnRequest | undefined;
    const mockSessions = {
      runTurn: async (req: RunTurnRequest) => {
        capturedReq = req;
        req.emit({ type: "reasoning-start", id: "r1" });
        req.emit({ type: "reasoning-delta", id: "r1", delta: "plan" });
        req.emit({ type: "reasoning-end", id: "r1" });
        req.emit({ type: "text-start", id: "t1" });
        req.emit({ type: "text-delta", id: "t1", delta: "hello " });
        req.emit({ type: "text-delta", id: "t1", delta: "world" });
        req.emit({ type: "text-end", id: "t1" });
        req.emit({
          type: "finish",
          finishReason: { unified: "stop", raw: "end_turn" },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 5, text: 3, reasoning: 2 },
          },
        });
      },
    } as unknown as SessionManager;

    const model = new AntigravityLanguageModel("antigravity-agent", "gemini-4-neon", mockSessions);
    const result = await model.doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "say hi" }] }],
      tools: [readTool, editTool],
      toolChoice: { type: "tool", toolName: "read" },
      headers: {
        "x-opencode-antigravity-kind": "primary",
        "x-opencode-antigravity-session": "ses_1",
      },
    });

    expect(result.content).toEqual([
      { type: "reasoning", text: "plan" },
      { type: "text", text: "hello world" },
    ]);
    expect(result.finishReason).toEqual({ unified: "stop", raw: "end_turn" });
    expect(result.usage.outputTokens.total).toBe(5);
    // toolChoice: { type: "tool", toolName: "read" } should filter tools down to just "read"
    expect(capturedReq?.tools.map((t) => t.name)).toEqual(["read"]);
  });

  test("extractTrailingToolResults preserves multimodal image and audio content blocks", () => {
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

    const extracted = extractTrailingToolResults(prompt);
    expect(extracted).toEqual([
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
  });

  test("appendTurnConstraints adds toolChoice and JSON responseFormat constraints", () => {
    const blocks = appendTurnConstraints([{ type: "text", text: "hi" }], {
      toolChoice: { type: "tool", toolName: "execute" },
      responseFormat: { type: "json", schema: { type: "object", properties: { ok: { type: "boolean" } } } },
    });

    expect(blocks.length).toBe(2);
    expect(blocks[1]?.type).toBe("text");
    if (blocks[1]?.type === "text") {
      expect(blocks[1].text).toContain("opencode_execute");
      expect(blocks[1].text).toContain("valid JSON");
      expect(blocks[1].text).toContain('"ok"');
    }
  });
});
