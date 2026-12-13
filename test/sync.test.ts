import { describe, expect, test } from "bun:test";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  buildSessionHistoryRecord,
  decideSync,
  truncateHistoryToCheckpoint,
} from "../src/sync/decide.js";
import { fingerprintPrompt, fingerprintSystemPrompt } from "../src/sync/fingerprint.js";

function userMsg(text: string): LanguageModelV3Prompt[number] {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistantMsg(text: string): LanguageModelV3Prompt[number] {
  return { role: "assistant", content: [{ type: "text", text }] };
}

describe("SyncDecision", () => {
  test("returns fresh when no prior record exists", () => {
    const prompt: LanguageModelV3Prompt = [userMsg("hello")];
    expect(decideSync(prompt, undefined)).toEqual({ kind: "fresh", start: 0 });
  });

  test("returns continue when only a new user turn is appended", () => {
    const turn1: LanguageModelV3Prompt = [userMsg("hello")];
    const record = { groups: fingerprintPrompt(turn1) };

    const turn2: LanguageModelV3Prompt = [userMsg("hello"), userMsg("follow up")];
    // Consecutive same-role merges into 1 group, so test normal user -> assistant -> user flow:
    const turn1Complete: LanguageModelV3Prompt = [userMsg("hello"), assistantMsg("hi there")];
    const recordComplete = { groups: fingerprintPrompt(turn1Complete) };
    const nextTurn: LanguageModelV3Prompt = [...turn1Complete, userMsg("next question")];

    expect(decideSync(nextTurn, recordComplete)).toEqual({ kind: "continue", start: 2 });
    expect(decideSync(turn2, record).kind).toBe("fresh");
  });

  test("returns catch-up when another provider handled intermediate turns", () => {
    const turn1: LanguageModelV3Prompt = [userMsg("hello"), assistantMsg("hi")];
    const record = { groups: fingerprintPrompt(turn1) };

    const switchedBack: LanguageModelV3Prompt = [
      ...turn1,
      userMsg("ask claude"),
      assistantMsg("claude answer"),
      userMsg("back to antigravity"),
    ];
    expect(decideSync(switchedBack, record)).toEqual({ kind: "catch-up", start: 2 });
  });

  test("returns changed when OpenCode compacts or rewrites history", () => {
    const original: LanguageModelV3Prompt = [
      userMsg("turn 1"),
      assistantMsg("reply 1"),
      userMsg("turn 2"),
      assistantMsg("reply 2"),
    ];
    const record = { groups: fingerprintPrompt(original) };

    const compacted: LanguageModelV3Prompt = [
      userMsg("Compacted summary of turns 1-2"),
      userMsg("turn 3"),
    ];
    expect(decideSync(compacted, record)).toEqual({ kind: "fresh", start: 0 });

    const editedMidHistory: LanguageModelV3Prompt = [
      userMsg("turn 1"),
      assistantMsg("reply 1"),
      userMsg("turn 2 edited"),
    ];
    expect(decideSync(editedMidHistory, record)).toEqual({ kind: "changed", start: 0 });
  });

  test("skips live session's own assistant reply when expectingAssistantReply is true (no context duplication)", () => {
    const turn1: LanguageModelV3Prompt = [{ role: "system", content: "Mode: build" }, userMsg("hello")];
    const record = {
      groups: fingerprintPrompt(turn1),
      systemHash: fingerprintSystemPrompt(turn1),
      expectingAssistantReply: true,
    };

    const turn2: LanguageModelV3Prompt = [
      { role: "system", content: "Mode: build" },
      userMsg("hello"),
      assistantMsg("hi from agy"),
      userMsg("follow up"),
    ];
    // Should skip assistantMsg("hi from agy") at index 2 and continue at index 3 (userMsg("follow up"))
    expect(decideSync(turn2, record)).toEqual({ kind: "continue", start: 3 });

    // If another provider answered in between, should skip agy's reply and catch up on the other provider's turns
    const switchedBack: LanguageModelV3Prompt = [
      { role: "system", content: "Mode: build" },
      userMsg("hello"),
      assistantMsg("hi from agy"),
      userMsg("ask claude"),
      assistantMsg("reply from claude"),
      userMsg("back to agy"),
    ];
    expect(decideSync(switchedBack, record)).toEqual({ kind: "catch-up", start: 3 });
  });

  test("returns continue with systemChanged when base system prompt changes mid-session (e.g. build -> plan)", () => {
    const turn1: LanguageModelV3Prompt = [{ role: "system", content: "Mode: build" }, userMsg("hello")];
    const record = {
      groups: fingerprintPrompt(turn1),
      systemHash: fingerprintSystemPrompt(turn1),
      expectingAssistantReply: true,
    };

    const turn2Plan: LanguageModelV3Prompt = [
      { role: "system", content: "Mode: plan" },
      userMsg("hello"),
      assistantMsg("hi"),
      userMsg("now plan"),
    ];
    expect(decideSync(turn2Plan, record)).toEqual({ kind: "continue", start: 3, systemChanged: true });

    // If another provider also answered in between, returns catch-up with systemChanged: true
    const turn2CatchUp: LanguageModelV3Prompt = [
      { role: "system", content: "Mode: plan" },
      userMsg("hello"),
      assistantMsg("hi"),
      userMsg("ask other"),
      assistantMsg("other reply"),
      userMsg("now plan"),
    ];
    expect(decideSync(turn2CatchUp, record)).toEqual({ kind: "catch-up", start: 3, systemChanged: true });
  });

  test("ignores mid-conversation system updates in fingerprintSystemPrompt so cache stays warm", () => {
    const turn1: LanguageModelV3Prompt = [
      { role: "system", content: "Base system prompt" },
      userMsg("hello"),
    ];
    const record = {
      groups: fingerprintPrompt(turn1),
      systemHash: fingerprintSystemPrompt(turn1),
      expectingAssistantReply: true,
    };

    const turn2: LanguageModelV3Prompt = [
      { role: "system", content: "Base system prompt" },
      userMsg("hello"),
      assistantMsg("hi"),
      { role: "system", content: "Mid-conversation catalog update" },
      userMsg("follow up"),
    ];

    expect(fingerprintSystemPrompt(turn2)).toBe(record.systemHash);
    expect(decideSync(turn2, record)).toEqual({ kind: "continue", start: 4 });
  });

  test("ignores OpenCode role:'user' <system-update> notices in fingerprintPrompt so adjacent user groups stay intact", () => {
    const turn1: LanguageModelV3Prompt = [
      { role: "system", content: "Base system prompt" },
      userMsg("hello"),
    ];
    const record = {
      groups: fingerprintPrompt(turn1),
      systemHash: fingerprintSystemPrompt(turn1),
      expectingAssistantReply: true,
    };

    // Even when a role:'user' <system-update> is inserted right after user("hello") or before user("follow up"),
    // prefix matching remains intact and decideSync returns "continue" pointing at user("follow up").
    const turn2: LanguageModelV3Prompt = [
      { role: "system", content: "Base system prompt" },
      userMsg("hello"),
      userMsg("<system-update>\nCode Mode catalog updated\n</system-update>"),
      assistantMsg("hi"),
      userMsg("<system-update>\nTab switched\n</system-update>"),
      userMsg("follow up"),
    ];

    expect(fingerprintSystemPrompt(turn2)).toBe(record.systemHash);
    expect(decideSync(turn2, record)).toEqual({ kind: "continue", start: 5 });
  });

  test("tracks per-turn messageId checkpoints and returns rewind on undo/edit (including mode switches)", () => {
    const sysBuild = { role: "system" as const, content: "Mode: build" };
    const sysPlan = { role: "system" as const, content: "Mode: plan" };

    const turn1: LanguageModelV3Prompt = [sysBuild, userMsg("turn 1")];
    const rec1 = buildSessionHistoryRecord(turn1, undefined, {
      expectingAssistantReply: true,
      lastTurnMessageId: "step-1",
    });
    expect(rec1.pendingCheckpoint).toEqual({ groupCount: 2, messageId: "step-1" });
    expect(rec1.checkpoints).toBeUndefined();

    const turn2: LanguageModelV3Prompt = [sysBuild, userMsg("turn 1"), assistantMsg("reply 1"), userMsg("turn 2")];
    expect(decideSync(turn2, rec1)).toEqual({ kind: "continue", start: 3 });
    const rec2 = buildSessionHistoryRecord(turn2, rec1, {
      expectingAssistantReply: true,
      lastTurnMessageId: "step-3",
    });
    expect(rec2.checkpoints).toEqual([{ groupCount: 2, messageId: "step-1" }]);
    expect(rec2.pendingCheckpoint).toEqual({ groupCount: 4, messageId: "step-3" });

    const editedTurn2: LanguageModelV3Prompt = [
      sysPlan,
      userMsg("turn 1"),
      assistantMsg("reply 1"),
      userMsg("turn 2 edited"),
    ];
    expect(decideSync(editedTurn2, rec2)).toEqual({
      kind: "rewind",
      start: 3,
      forkMessageId: "step-1",
      checkpointGroupCount: 2,
      systemChanged: true,
    });

    const rewoundRec = truncateHistoryToCheckpoint(rec2, 2);
    expect(decideSync(editedTurn2, rewoundRec)).toEqual({
      kind: "continue",
      start: 3,
      systemChanged: true,
    });

    const recAfterRewind = buildSessionHistoryRecord(editedTurn2, rewoundRec, {
      expectingAssistantReply: true,
      lastTurnMessageId: "step-3-forked",
    });
    expect(recAfterRewind.checkpoints).toEqual([{ groupCount: 2, messageId: "step-1" }]);
    expect(recAfterRewind.pendingCheckpoint).toEqual({ groupCount: 4, messageId: "step-3-forked" });

    const compacted: LanguageModelV3Prompt = [sysBuild, userMsg("Compacted summary")];
    expect(decideSync(compacted, rec2)).toEqual({ kind: "fresh", start: 0 });
  });
});
