import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AgyAcpClient } from "../src/acp/client.js";
import { ensureBridgeAgentFile } from "../src/acp/agent-file.js";
import { registerProfileHooks } from "../src/hooks.js";
import { resolvePluginConfig, type ProfileConfig } from "../src/config.js";
import { PendingTools } from "../src/mcp/pending.js";
import { SessionManager } from "../src/sessions.js";
import type { Plugin } from "@opencode/plugin";

function makeFakeSession(overrides: Record<string, unknown> = {}) {
  const pendingTools = new PendingTools();
  const listeners = new Map();
  const calls = { closeSession: 0, close: 0, mcpClose: 0, cancel: 0 };
  const session: Record<string, unknown> = {
    opencodeSessionId: "ses_test_1",
    profileKey: "test",
    handle: {
      client: {
        isClosed: false,
        supportsFork: false,
        cancel: () => { calls.cancel++; },
        closeSession: async () => { calls.closeSession++; },
        close: () => { calls.close++; },
      },
      listeners,
      refCount: 1,
    },
    mcpServer: { updateTools: () => false, close: async () => { calls.mcpClose++; } },
    pendingTools,
    agySessionId: "agy_1",
    activePromptPromise: undefined,
    activeStep: undefined,
    bufferedUpdates: [],
    bufferedToolCalls: [],
    idleTimer: undefined,
    ...overrides,
  };
  return { session: session as never, fake: session, pendingTools, calls };
}

function wireBridge(fake: Record<string, unknown>, pendingTools: PendingTools) {
  pendingTools.onToolCall((call) => {
    const activeStep = fake.activeStep as { onToolCall: (c: unknown) => void } | undefined;
    if (activeStep) activeStep.onToolCall(call);
    else (fake.bufferedToolCalls as unknown[]).push(call);
  });
}

async function writeFakeAgy(dir: string): Promise<string> {
  const script = [
    "#!/usr/bin/env node",
    "import fs from 'node:fs';",
    "import readline from 'node:readline';",
    "const mode = process.env.FAKE_AGY_MODE || 'ok';",
    "if (mode === 'spew') { process.stderr.write('x'.repeat(200000)); }",
    "if (mode === 'hang') { setInterval(() => {}, 1000); } else {",
    "const rl = readline.createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    "  let msg; try { msg = JSON.parse(line); } catch { return; }",
    "  if (msg.method === 'initialize' && typeof msg.id === 'number') {",
    "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\\n');",
    "    if (mode === 'spew') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'client/test', params: {} }) + '\\n');",
    "  } else if (typeof msg.id === 'number' && !msg.method && process.env.FAKE_AGY_OUT) {",
    "    fs.writeFileSync(process.env.FAKE_AGY_OUT, line);",
    "  }",
    "});",
    "}",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const filePath = path.join(dir, "fake-agy.mjs");
  await fs.writeFile(filePath, script, "utf8");
  await fs.chmod(filePath, 0o755);
  return filePath;
}

describe("Hardening: buffering, locking, abort, client, retry, agent file", () => {
  test("replays late tool calls buffered between steps instead of dropping them", async () => {
    const config = resolvePluginConfig({ toolCallBatchMs: 25 });
    const manager = new SessionManager(config, config.profiles[0]!, process.cwd());
    const { session, fake, pendingTools } = makeFakeSession();
    wireBridge(fake, pendingTools);
    const executeStep = (manager as unknown as { executeStep: (...a: never[]) => Promise<void> }).executeStep.bind(manager) as (...a: unknown[]) => Promise<void>;
    const emitted: Array<{ type: string }> = [];
    const ac = new AbortController();
    let p1!: Promise<unknown>;
    await executeStep(session, { emit: (p: never) => emitted.push(p), signal: ac.signal }, async () => {
      p1 = pendingTools.enqueue("read", { path: "a.ts" });
      fake.activePromptPromise = new Promise<void>(() => undefined);
    });
    expect(emitted.filter((p) => p.type === "tool-call").length).toBe(1);
    const p2 = pendingTools.enqueue("read", { path: "late.ts" });
    expect((fake.bufferedToolCalls as unknown[]).length).toBe(1);
    emitted.length = 0;
    await executeStep(session, { emit: (p: never) => emitted.push(p), signal: ac.signal }, async () => undefined);
    expect(emitted.filter((p) => p.type === "tool-call").length).toBe(1);
    pendingTools.cancelAll("done");
    await Promise.allSettled([p1, p2]);
  });

  test("abort retires the live session so stale state is never reused", async () => {
    const config = resolvePluginConfig({});
    const profile = config.profiles[0]!;
    const manager = new SessionManager(config, profile, process.cwd());
    const { session, fake, pendingTools, calls } = makeFakeSession({ opencodeSessionId: "ses_abort" });
    (manager as unknown as { live: Map<string, unknown> }).live.set(profile.id + "::ses_abort", session);
    const executeStep = (manager as unknown as { executeStep: (...a: never[]) => Promise<void> }).executeStep.bind(manager) as (...a: unknown[]) => Promise<void>;
    const ac = new AbortController();
    const stepPromise = executeStep(session, { emit: () => undefined, signal: ac.signal }, async () => { await new Promise<void>(() => undefined); });
    setTimeout(() => ac.abort(), 10);
    await expect(stepPromise).rejects.toThrow(/aborted/i);
    await Bun.sleep(30);
    const live = (manager as unknown as { live: Map<string, unknown> }).live;
    expect(live.has(profile.id + "::ses_abort")).toBe(false);
    expect(fake.activeStep).toBeUndefined();
    expect(calls.closeSession).toBe(1);
    expect(calls.mcpClose).toBe(1);
    pendingTools.cancelAll("done");
  });

  test("per-session lock serializes overlapping turns and resume clears idle timer", async () => {
    const config = resolvePluginConfig({});
    const profile = config.profiles[0]!;
    const manager = new SessionManager(config, profile, process.cwd());
    const order: string[] = [];
    const withLock = (manager as unknown as { withSessionLock: <T>(k: string, fn: () => Promise<T>) => Promise<T> }).withSessionLock.bind(manager);
    await Promise.all([
      withLock("k1", async () => { order.push("start1"); await Bun.sleep(30); order.push("end1"); }),
      withLock("k1", async () => { order.push("start2"); }),
    ]);
    expect(order).toEqual(["start1", "end1", "start2"]);
    const { session, fake } = makeFakeSession({ opencodeSessionId: "ses_resume" });
    (manager as unknown as { live: Map<string, unknown> }).live.set(profile.id + "::ses_resume", session);
    const initialTimer = setTimeout(() => undefined, 10000);
    (fake as { idleTimer?: ReturnType<typeof setTimeout> }).idleTimer = initialTimer;
    let timerDuringStep: unknown = "unset";
    (manager as unknown as Record<string, unknown>).executeStep = async (_s: unknown, _r: unknown, startOrResume: () => Promise<void>) => {
      timerDuringStep = (fake as { idleTimer?: unknown }).idleTimer;
      await startOrResume();
    };
    const resume = (manager as unknown as { resumeWaitingTurn: (...a: unknown[]) => Promise<void> }).resumeWaitingTurn.bind(manager);
    await resume(session, {
      tools: [],
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      emit: () => undefined,
      signal: new AbortController().signal,
    }, []);
    expect(timerDuringStep).toBeUndefined();
    // Completed turn arms a fresh idle timer automatically so idle sessions cannot leak.
    const nextTimer = (fake as { idleTimer?: ReturnType<typeof setTimeout> }).idleTimer;
    expect(nextTimer).toBeDefined();
    expect(nextTimer).not.toBe(initialTimer);
    if (nextTimer) clearTimeout(nextTimer);
  });

  test("AgyAcpClient drains >64KB stderr, replies -32601, times out, and rejects bad spawn paths", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-fake-"));
    try {
      const fakePath = await writeFakeAgy(dir);
      const base = resolvePluginConfig({});
      process.env.FAKE_AGY_MODE = "spew";
      const outFile = path.join(dir, "client-response.json");
      process.env.FAKE_AGY_OUT = outFile;
      const client = await AgyAcpClient.start({ config: { ...base, agyPath: fakePath }, profile: base.profiles[0]!, cwd: process.cwd() });
      let captured = "";
      for (let i = 0; i < 40 && !captured; i++) {
        await Bun.sleep(100);
        captured = await fs.readFile(outFile, "utf8").catch(() => "");
      }
      expect(captured).toContain('"id":99');
      expect(captured).toContain("-32601");
      client.close();
      process.env.FAKE_AGY_MODE = "hang";
      const started = Date.now();
      await expect(AgyAcpClient.start({ config: { ...base, agyPath: fakePath }, profile: base.profiles[0]!, cwd: process.cwd(), rpcTimeoutMs: 400 })).rejects.toThrow(/timed out/i);
      expect(Date.now() - started).toBeLessThan(5000);
      const bogusStart = Date.now();
      await expect(AgyAcpClient.start({ config: { ...base, agyPath: "/nonexistent/agy-does-not-exist-xyz" }, profile: base.profiles[0]!, cwd: process.cwd(), rpcTimeoutMs: 5000 })).rejects.toThrow(/Failed to spawn|exited|ENOENT/i);
      expect(Date.now() - bogusStart).toBeLessThan(5000);
    } finally {
      delete process.env.FAKE_AGY_MODE;
      delete process.env.FAKE_AGY_OUT;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("retry hook disables retries only for quota/auth/abort errors", async () => {
    const handlers = new Map<string, (event: Record<string, unknown>) => unknown>();
    const mockCtx = {
      aisdk: { hook: async () => undefined },
      session: {
        hook: async (name: string, handler: (e: Record<string, unknown>) => unknown) => { handlers.set(name, handler); },
        get: async () => undefined,
      },
    } as unknown as Plugin.Context;
    const profile: ProfileConfig = { id: "default", name: "Antigravity", authMode: "oauth-personal" };
    await registerProfileHooks(mockCtx, profile, {} as never);
    const retry = handlers.get("retry")!;
    const quotaEvent: Record<string, unknown> = { error: { message: "Individual quota reached" }, decision: undefined };
    await retry(quotaEvent);
    expect(quotaEvent.decision).toEqual({ retry: false });
    const networkEvent: Record<string, unknown> = { error: { message: "ECONNRESET network timeout" }, decision: undefined };
    await retry(networkEvent);
    expect(networkEvent.decision).toBeUndefined();
  });

  test("ensureBridgeAgentFile is write-if-changed, atomic, and concurrency-safe", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "agy-agent-atomic-"));
    try {
      const profile: ProfileConfig = { id: "test", name: "Test", authMode: "oauth-personal", geminiDir: tmpDir };
      const filePath = await ensureBridgeAgentFile("opencode-bridge", profile);
      const firstStat = await fs.stat(filePath);
      await Bun.sleep(30);
      await ensureBridgeAgentFile("opencode-bridge", profile);
      const secondStat = await fs.stat(filePath);
      expect(secondStat.mtimeMs).toBe(firstStat.mtimeMs);
      await Promise.all(Array.from({ length: 5 }, () => ensureBridgeAgentFile("opencode-bridge", profile)));
      const content = await fs.readFile(filePath, "utf8");
      expect(content).toContain("tools: []");
      const entries = await fs.readdir(path.dirname(filePath));
      expect(entries.filter((e) => e.endsWith(".tmp"))).toEqual([]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("audit regression tests", () => {
  test("PendingTools.cancelExcept preserves replayed buffered tool calls and cancels orphans", async () => {
    const { PendingTools } = await import("../src/mcp/pending.js");
    const pending = new PendingTools();
    const calls: string[] = [];
    pending.onToolCall((c) => calls.push(c.callId));

    const p1 = pending.enqueue("read", { path: "a" });
    const p2 = pending.enqueue("read", { path: "b" });
    const p3 = pending.enqueue("read", { path: "c" });

    // Resolve p1, keep p2 (buffered late call), cancel p3 (orphan)
    pending.resolve(calls[0]!, { content: [{ type: "text", text: "ok-1" }] });
    pending.cancelExcept(new Set([calls[1]!]), "Orphaned");

    expect(await p1).toEqual({ content: [{ type: "text", text: "ok-1" }] });
    expect(await p3).toEqual({ isError: true, content: [{ type: "text", text: "Orphaned" }] });
    expect(pending.hasPendingId(calls[1]!)).toBe(true);

    pending.resolve(calls[1]!, { content: [{ type: "text", text: "ok-2" }] });
    expect(await p2).toEqual({ content: [{ type: "text", text: "ok-2" }] });
  });

  test("OpenCodeMcpServer.close cancels pending calls and terminates open SSE clients", async () => {
    const { PendingTools } = await import("../src/mcp/pending.js");
    const { OpenCodeMcpServer } = await import("../src/mcp/server.js");
    const pending = new PendingTools();
    const server = await OpenCodeMcpServer.start([{ name: "read", inputSchema: { type: "object" } }], pending);

    // Open an SSE stream
    const sseAbort = new AbortController();
    const sseRes = await fetch(server.endpointUrl, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);

    // Enqueue a pending call
    const pendingPromise = pending.enqueue("read", {});

    // Close must not hang and must cancel the pending call
    await server.close();
    sseAbort.abort();
    const res = await pendingPromise;
    expect(res.isError).toBe(true);
    expect(res.content[0]?.type === "text" ? res.content[0].text : "").toContain("closed");
  });

  test("AgyAcpClient replies -32601 to colliding numeric ID and string ID server->client requests", async () => {
    const { AgyAcpClient } = await import("../src/acp/client.js");
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");

    const scriptPath = path.join(os.tmpdir(), `fake-agy-rpc-${Date.now()}.mjs`);
    await fs.writeFile(
      scriptPath,
      `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const replies = [];
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    // Send colliding server->client request id:1 AND string id:"srv-1" BEFORE answering initialize id:1
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "fs/read_text_file", params: {} }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "srv-1", method: "fs/write_text_file", params: {} }) + "\\n");
    return;
  }
  if (msg.error && msg.error.code === -32601) {
    replies.push(msg.id);
    if (replies.includes(1) && replies.includes("srv-1")) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
    }
  }
});
`,
      { mode: 0o755 },
    );

    try {
      const client = await AgyAcpClient.start({
        config: {
          agyPath: scriptPath,
          agentName: "opencode-bridge",
          disableTelemetry: true,
          idleTimeoutMs: 60_000,
          toolCallBatchMs: 20,
          compactionHeadroomTokens: 30_000,
          maxMcpToolOutputChars: 8_000,
          profiles: [],
        },
        profile: { id: "test", name: "Test", authMode: "oauth-personal" },
        cwd: os.tmpdir(),
        rpcTimeoutMs: 5_000,
      });
      expect(client.isClosed).toBe(false);
      client.close();
    } finally {
      await fs.rm(scriptPath, { force: true });
    }
  });
});
