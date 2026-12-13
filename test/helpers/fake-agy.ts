import fs from "node:fs/promises";
import path from "node:path";

export interface FakeAgyEvent {
  readonly pid: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface FakeAgyHarness {
  readonly binPath: string;
  readonly logPath: string;
  readonly statePath: string;
  readEvents(): Promise<FakeAgyEvent[]>;
  clearEvents(): Promise<void>;
}

const FAKE_AGY_SCRIPT = String.raw`#!/usr/bin/env bun
import fs from "node:fs";
import readline from "node:readline";

const logPath = process.env.FAKE_AGY_LOG || "";
const statePath = process.env.FAKE_AGY_STATE || "";
const mode = process.env.FAKE_AGY_MODE || "ok";
const initMode = process.env.FAKE_AGY_INIT_MODE || "default";
const forkMode = process.env.FAKE_AGY_FORK_MODE || "default";

function logEvent(method, params) {
  if (!logPath) return;
  fs.appendFileSync(logPath, JSON.stringify({ pid: process.pid, method, params }) + "\n");
}

function loadState() {
  if (!statePath || !fs.existsSync(statePath)) return { seq: 0, sessions: {} };
  try {
    return JSON.parse(fs.readFileSync(statePath, "utf8"));
  } catch {
    return { seq: 0, sessions: {} };
  }
}

function saveState(state) {
  if (!statePath) return;
  fs.writeFileSync(statePath, JSON.stringify(state));
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function mcpRpc(url, method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const json = await res.json();
  return json.result;
}

if (mode === "spew") {
  process.stderr.write("x".repeat(200_000));
}
if (mode === "hang") {
  setInterval(() => {}, 10_000);
}

const cancelled = new Set();
const rl = readline.createInterface({ input: process.stdin });

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "session/cancel") {
    logEvent(msg.method, msg.params);
    if (msg.params?.sessionId) cancelled.add(msg.params.sessionId);
    return;
  }
  if (msg.id === undefined) return;
  logEvent(msg.method, msg.params);

  if (mode === "hang") return;

  if (msg.method === "initialize") {
    if (mode === "id_collision") {
      // Send colliding numeric ID and string ID server->client requests before replying
      send({ jsonrpc: "2.0", id: 2, method: "session/request_permission", params: {} });
      send({ jsonrpc: "2.0", id: "srv-req-1", method: "fs/read_text_file", params: {} });
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, fork: {} },
          mcpCapabilities: { http: true },
          _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        },
        agentInfo: { name: "fake-agy", version: "1.5.30" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const state = loadState();
    state.seq += 1;
    const sessionId = "agy_sess_" + state.seq;
    const mcpUrl = msg.params?.mcpServers?.[0]?.url || "";
    const systemAppend = msg.params?._meta?.antigravity?.systemPrompt?.append || "";
    state.sessions[sessionId] = {
      mcpUrl,
      systemAppend,
      model: "gemini-4-neon",
      effort: "high",
      mode: initMode,
      stepSeq: 0,
      turns: [],
    };
    saveState(state);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "usage_update", used: 0, size: 1_048_576 } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        modes: {
          currentModeId: initMode,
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
              { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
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
            { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
            { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
            { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
            { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
            { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
            { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
            { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
            { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
            { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            { modelId: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
            { modelId: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
            { modelId: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
          ],
        },
        _meta: { antigravity: { tier: { id: "g1-pro", name: "Pro" } } },
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    const state = loadState();
    const sid = msg.params?.sessionId;
    const sess = state.sessions[sid];
    if (!sess) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found" } });
      return;
    }
    const mcpUrl = msg.params?.mcpServers?.[0]?.url;
    if (mcpUrl) sess.mcpUrl = mcpUrl;
    if (msg.params?._meta?.antigravity?.systemPrompt?.append) {
      sess.systemAppend = msg.params._meta.antigravity.systemPrompt.append;
    }
    saveState(state);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: sid, modes: { currentModeId: sess.mode, availableModes: [] } },
    });
    return;
  }

  if (msg.method === "session/fork") {
    const state = loadState();
    const src = state.sessions[msg.params?.sessionId];
    if (!src) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Source session not found" } });
      return;
    }
    const forkMsgId = msg.params?._meta?.jetbrains?.air?.fork?.messageId;
    let turns = [...src.turns];
    if (forkMsgId) {
      const idx = turns.findIndex((t) => t.messageId === forkMsgId);
      if (idx === -1) {
        send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown messageId: " + forkMsgId } });
        return;
      }
      turns = turns.slice(0, idx + 1);
    }
    state.seq += 1;
    const newSid = "agy_fork_" + state.seq;
    state.sessions[newSid] = {
      ...src,
      mcpUrl: msg.params?.mcpServers?.[0]?.url || src.mcpUrl,
      mode: forkMode,
      stepSeq: turns.length * 2,
      turns,
    };
    saveState(state);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: newSid, modes: { currentModeId: forkMode, availableModes: [] } },
    });
    return;
  }

  if (msg.method === "session/set_mode") {
    const state = loadState();
    const sess = state.sessions[msg.params?.sessionId];
    if (sess) {
      sess.mode = msg.params?.modeId || "default";
      saveState(state);
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const state = loadState();
    const sess = state.sessions[msg.params?.sessionId];
    if (sess) {
      if (msg.params?.configId === "model") {
        sess.model = msg.params.value;
      } else if (msg.params?.configId === "thought_level") {
        if (sess.model === "gemini-4-carbon" && msg.params.value === "xhigh") {
          send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32602, message: 'Thinking level "xhigh" is not offered for model "Gemini 4 Carbon"' },
          });
          return;
        }
        sess.effort = msg.params.value;
      }
      saveState(state);
    }
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const state = loadState();
    const sess = state.sessions[sid];
    if (!sess) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Session not found" } });
      return;
    }

    const promptText = (msg.params?.prompt || []).map((b) => b.text || "").join("\n");
    if (promptText.includes("[FAIL_MODEL]") || (mode === "fail_title" && sess.model === "gemini-3-flash")) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Simulated model failure" } });
      return;
    }

    if (promptText.includes("[HANG_UNTIL_CANCEL]")) {
      const interval = setInterval(() => {
        if (cancelled.has(sid)) {
          clearInterval(interval);
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "cancelled" } });
        }
      }, 15);
      return;
    }

    let replyText = "";

    // Real HTTP MCP tool invocation paths
    if (promptText.includes("[LIST_MCP_TOOLS]") && sess.mcpUrl) {
      await mcpRpc(sess.mcpUrl, "initialize", {});
      const list = await mcpRpc(sess.mcpUrl, "tools/list", {});
      replyText = JSON.stringify(list.tools);
    } else if (promptText.includes("[CALL_PARALLEL]") && sess.mcpUrl) {
      const [r1, r2] = await Promise.all([
        mcpRpc(sess.mcpUrl, "tools/call", { name: "opencode_read", arguments: { path: "a.ts" } }),
        mcpRpc(sess.mcpUrl, "tools/call", { name: "opencode_edit", arguments: { path: "b.ts" } }),
      ]);
      replyText = "TOOLS:" + (r1.content?.[0]?.text || "") + "|" + (r2.content?.[0]?.text || "");
    } else if (promptText.includes("[STRAY_TOOL]") && sess.mcpUrl) {
      const r = await mcpRpc(sess.mcpUrl, "tools/call", { name: "opencode_read", arguments: { path: "x.ts" } });
      replyText = "COMPACT_SUMMARY(stray_isError=" + Boolean(r.isError) + ")";
    } else if (promptText.includes("[RECALL_KEYS]")) {
      const keys = [];
      for (const t of sess.turns) {
        const matches = t.prompt.match(/KEY-[A-Z0-9]+/g);
        if (matches) keys.push(...matches);
      }
      replyText = "KEYS:" + keys.join(",");
    } else {
      replyText = "ACK:" + sess.model + ":" + sess.effort + ":" + sess.mode + ":" + promptText.slice(0, 80);
    }

    sess.stepSeq += 1;
    const messageId = "step-" + sess.stepSeq;
    sess.turns.push({ messageId, prompt: promptText, reply: replyText });
    saveState(state);

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_thought_chunk", messageId, content: { type: "text", text: "thinking" } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text: replyText } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "usage_update", used: 1200 + sess.turns.length * 100, size: 1_048_576 },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 1000, outputTokens: 25, cachedReadTokens: 600, thoughtTokens: 10 },
      },
    });
    return;
  }

  send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`;

export async function createFakeAgyHarness(dir: string): Promise<FakeAgyHarness> {
  const binPath = path.join(dir, "fake-agy");
  const logPath = path.join(dir, "acp-events.jsonl");
  const statePath = path.join(dir, "acp-state.json");
  await fs.writeFile(binPath, FAKE_AGY_SCRIPT, { mode: 0o755 });
  await fs.writeFile(logPath, "", "utf8");

  return {
    binPath,
    logPath,
    statePath,
    async readEvents() {
      const raw = await fs.readFile(logPath, "utf8").catch(() => "");
      return raw
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as FakeAgyEvent);
    },
    async clearEvents() {
      await fs.writeFile(logPath, "", "utf8");
    },
  };
}
