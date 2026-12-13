import { describe, expect, test } from "bun:test";
import { isOrchestratorModelId, parseProbedModels } from "../src/acp/probe.js";
import type { AcpSessionResult } from "../src/acp/types.js";
import { resolvePluginConfig } from "../src/config.js";

const SAMPLE_SESSION_NEW: AcpSessionResult = {
  sessionId: "sess-probe-1",
  modes: {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions: [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
        { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        { value: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      ],
    },
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
  ],
  models: {
    currentModelId: "gemini-4-neon-high",
    availableModels: [
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
      { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
      { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
      { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
      { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
      { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
      { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { modelId: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
      { modelId: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
      { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
      { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
      { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
      { modelId: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
      { modelId: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
      { modelId: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
    ],
  },
};

describe("parseProbedModels & orchestrator filtering", () => {
  test("excludes Antigravity orchestrator meta-models by default and extracts exact per-model efforts", () => {
    const models = parseProbedModels(SAMPLE_SESSION_NEW, 1_048_576);
    const byId = new Map(models.map((m) => [m.id, m]));

    expect(isOrchestratorModelId("gemini-pro-orchestrator-neon")).toBe(true);
    expect(isOrchestratorModelId("gemini-4-neon")).toBe(false);

    expect(byId.has("gemini-pro-orchestrator-neon")).toBe(false);
    expect(byId.has("gemini-pro-orchestrator")).toBe(false);
    expect(byId.has("gemini-pro-orchestrator-argon")).toBe(false);

    expect(byId.get("gemini-4-neon")?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(byId.get("gemini-4-hydrogen")?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(byId.get("gemini-4-carbon")?.efforts).toEqual(["low", "medium", "high"]);
    expect(byId.get("claude-opus-5-5")?.efforts).toEqual(["low", "medium", "high"]);
    expect(byId.get("claude-sonnet-5-5")?.efforts).toEqual(["low", "medium", "high"]);
  });

  test("includes orchestrator models with empty efforts when includeOrchestratorModels is true", () => {
    const models = parseProbedModels(SAMPLE_SESSION_NEW, 1_048_576, {
      includeOrchestratorModels: true,
    });
    const byId = new Map(models.map((m) => [m.id, m]));
    expect(byId.get("gemini-pro-orchestrator-neon")?.efforts).toEqual([]);
    expect(byId.get("gemini-pro-orchestrator")?.efforts).toEqual([]);
    expect(byId.get("gemini-pro-orchestrator-argon")?.efforts).toEqual([]);
  });

  test("falls back to thought_level options when availableModels is absent", () => {
    const minimal: AcpSessionResult = {
      sessionId: "sess-min",
      configOptions: SAMPLE_SESSION_NEW.configOptions,
    };
    const models = parseProbedModels(minimal, 1_000_000);
    expect(models.find((m) => m.id === "gemini-4-carbon")?.efforts).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(models.some((m) => m.id.includes("orchestrator"))).toBe(false);
  });

  test("PluginConfig defaults eagerMcpTools to true and includeOrchestratorModels to false", () => {
    const defaults = resolvePluginConfig({});
    expect(defaults.eagerMcpTools).toBe(true);
    expect(defaults.includeOrchestratorModels).toBe(false);

    const overridden = resolvePluginConfig({
      eagerMcpTools: false,
      includeOrchestratorModels: true,
    });
    expect(overridden.eagerMcpTools).toBe(false);
    expect(overridden.includeOrchestratorModels).toBe(true);
  });
});
