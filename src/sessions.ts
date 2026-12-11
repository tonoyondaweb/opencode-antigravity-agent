import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { ensureBridgeAgentFile } from "./acp/agent-file.js";
import { AgyAcpClient } from "./acp/client.js";
import type { AcpSessionUpdate } from "./acp/types.js";
import type { PluginConfig, ProfileConfig } from "./config.js";
import {
  appendTurnConstraints,
  convertPromptSliceToAcp,
  extractSystemPrompt,
  extractTrailingToolResults,
} from "./language-model/convert-prompt.js";
import { createStreamConverter } from "./language-model/convert-stream.js";
import type { RequestKind } from "./language-model/request-kind.js";
import { type DispatchedToolCall, PendingTools } from "./mcp/pending.js";
import { OpenCodeMcpServer } from "./mcp/server.js";
import { decideSync, type SessionHistoryRecord } from "./sync/decide.js";
import { fingerprintPrompt, fingerprintSystemPrompt } from "./sync/fingerprint.js";

export interface RunTurnRequest {
  readonly opencodeSessionId?: string;
  readonly sourceSessionId?: string;
  readonly kind: RequestKind;
  readonly modelId: string;
  readonly effort?: string;
  readonly prompt: LanguageModelV3Prompt;
  readonly tools: readonly LanguageModelV3FunctionTool[];
  readonly toolChoice?: LanguageModelV3CallOptions["toolChoice"];
  readonly responseFormat?: LanguageModelV3CallOptions["responseFormat"];
  readonly emit: (part: LanguageModelV3StreamPart) => void;
  readonly signal: AbortSignal;
}

/**
 * Shared handle around an `AgyAcpClient` subprocess so forked sessions can share
 * a live process/KV-cache safely via ref-counting, closing the subprocess only when
 * the last attached session is retired.
 */
interface ClientHandle {
  readonly client: AgyAcpClient;
  readonly listeners: Map<string, (update: AcpSessionUpdate) => void>;
  refCount: number;
}

interface ActiveStepHooks {
  readonly onUpdate: (update: AcpSessionUpdate) => void;
  readonly onToolCall: (call: DispatchedToolCall) => void;
}

interface LiveSession {
  readonly opencodeSessionId: string;
  readonly profileKey: string;
  readonly handle: ClientHandle;
  readonly mcpServer: OpenCodeMcpServer;
  readonly pendingTools: PendingTools;
  agySessionId: string;
  currentModelId?: string;
  currentEffort?: string;
  history?: SessionHistoryRecord;
  activePromptPromise?: Promise<void>;
  activeStep?: ActiveStepHooks;
  readonly bufferedUpdates: AcpSessionUpdate[];
  readonly bufferedToolCalls: DispatchedToolCall[];
  idleTimer?: ReturnType<typeof setTimeout>;
}

function profileIdentityKey(profile: ProfileConfig): string {
  return `${profile.id}|${profile.authMode}|${profile.geminiDir ?? ""}|${profile.appDataDir ?? ""}|${profile.gcpProject ?? ""}`;
}

/**
 * Manages persistent `agy acp` sessions per `(opencodeSessionId, profile.id)` pair:
 * - Serializes overlapping turns per session to prevent subprocess/MCP leaks.
 * - Preserves live stateful Antigravity sessions across turns (cache-warm).
 * - Buffers late parallel tool calls & updates arriving between steps so none are dropped.
 * - Uses `PendingTools` + local HTTP MCP server so OpenCode owns tool execution & permissions.
 * - Uses `SyncDecision` to detect OpenCode compaction / undo / system-prompt / cross-provider switches and rotate cleanly.
 * - Uses native `session/fork` for primary forks and `compaction`/`generate` branches when safe.
 */
export class SessionManager {
  private readonly live = new Map<string, LiveSession>();
  private readonly sessionLocks = new Map<string, Promise<void>>();

  constructor(
    private readonly config: PluginConfig,
    private readonly baseProfile: ProfileConfig,
    private readonly cwd: string,
    private readonly resolveProfile: () => Promise<ProfileConfig> = async () => baseProfile,
  ) {}

  private key(opencodeSessionId: string): string {
    return `${this.baseProfile.id}::${opencodeSessionId}`;
  }

  private async withSessionLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(key) ?? Promise.resolve();
    const next = Promise.withResolvers<void>();
    const chain = prev.catch(() => undefined).then(() => next.promise);
    this.sessionLocks.set(key, chain);

    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      next.resolve();
      if (this.sessionLocks.get(key) === chain) {
        this.sessionLocks.delete(key);
      }
    }
  }

  private clearIdleTimer(session: LiveSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  private async releaseSession(session: LiveSession, cancelReason: string): Promise<void> {
    this.clearIdleTimer(session);
    session.activeStep = undefined;
    session.bufferedUpdates.length = 0;
    session.bufferedToolCalls.length = 0;
    session.pendingTools.onToolCall(undefined);
    session.pendingTools.cancelAll(cancelReason);
    session.handle.listeners.delete(session.agySessionId);
    await session.handle.client.closeSession(session.agySessionId);
    session.handle.refCount = Math.max(0, session.handle.refCount - 1);
    if (session.handle.refCount === 0) {
      session.handle.client.close();
    }
    await session.mcpServer.close();
  }

  markIdle(opencodeSessionId: string): void {
    const k = this.key(opencodeSessionId);
    const session = this.live.get(k);
    if (!session) return;
    this.clearIdleTimer(session);
    session.idleTimer = setTimeout(() => {
      void this.retire(opencodeSessionId);
    }, this.config.idleTimeoutMs);
  }

  async retire(opencodeSessionId: string): Promise<void> {
    const k = this.key(opencodeSessionId);
    const session = this.live.get(k);
    if (!session) return;
    this.live.delete(k);
    await this.releaseSession(session, "Session closed.");
  }

  async closeAll(): Promise<void> {
    const keys = [...this.live.keys()];
    await Promise.all(
      keys.map(async (k) => {
        const session = this.live.get(k);
        if (!session) return;
        this.live.delete(k);
        await this.releaseSession(session, "Plugin shutting down.");
      }),
    );
  }

  async runTurn(req: RunTurnRequest): Promise<void> {
    const isBranch = req.kind === "compaction" || req.kind === "generate";
    const isPrimary = req.kind === "primary" && Boolean(req.opencodeSessionId);

    // Ephemeral / branch execution (compaction, generate, title, or no sessionId)
    if (!isPrimary) {
      await this.runBranchOrEphemeral(req, isBranch);
      return;
    }

    const opencodeSessionId = req.opencodeSessionId!;
    const k = this.key(opencodeSessionId);
    await this.withSessionLock(k, () => this.runPrimaryTurnLocked(opencodeSessionId, k, req));
  }

  private async runPrimaryTurnLocked(
    opencodeSessionId: string,
    k: string,
    req: RunTurnRequest,
  ): Promise<void> {
    let session = this.live.get(k);

    if (session?.handle.client.isClosed) {
      await this.retire(opencodeSessionId);
      session = undefined;
    }

    // Check if we are resuming an open turn waiting on OpenCode tool execution
    if (session && session.pendingTools.hasPending) {
      const toolResults = extractTrailingToolResults(req.prompt);
      if (toolResults.length > 0) {
        await this.resumeWaitingTurn(session, req, toolResults);
        return;
      }
      // User interrupted or changed history while tools were pending -> cancel & rotate
      session.pendingTools.cancelAll("History changed.");
      session.handle.client.cancel(session.agySessionId);
      await this.retire(opencodeSessionId);
      session = undefined;
    }

    // Decide whether to continue the live session or rotate (e.g. after OpenCode compaction or system prompt change)
    let sync = decideSync(req.prompt, session?.history);
    if (session && (sync.kind === "changed" || sync.kind === "fresh")) {
      await this.retire(opencodeSessionId);
      session = undefined;
    }

    if (!session) {
      session = await this.createLiveSession(opencodeSessionId, req);
      this.live.set(k, session);
      // If createLiveSession adopted a forked session with inherited history, recompute sync against it.
      if (session.history) {
        sync = decideSync(req.prompt, session.history);
      }
    } else {
      this.clearIdleTimer(session);
      session.mcpServer.updateTools(req.tools);
    }

    await this.applyModelOptions(session, req.modelId, req.effort);
    const startIndex = session.history ? sync.start : 0;
    const blocks = appendTurnConstraints(convertPromptSliceToAcp(req.prompt, startIndex), {
      toolChoice: req.toolChoice,
      responseFormat: req.responseFormat,
    });

    await this.executeStep(session, req, () => {
      session!.activePromptPromise = session!.handle.client
        .prompt(session!.agySessionId, blocks)
        .then(() => undefined);
      return session!.activePromptPromise;
    });

    if (this.live.get(k) === session) {
      session.history = {
        groups: fingerprintPrompt(req.prompt),
        systemHash: fingerprintSystemPrompt(req.prompt),
        expectingAssistantReply: !session.pendingTools.hasPending,
      };
    }
  }

  private attachPersistentSessionHandlers(session: LiveSession): void {
    session.handle.listeners.set(session.agySessionId, (update) => {
      if (session.activeStep) {
        session.activeStep.onUpdate(update);
      } else {
        session.bufferedUpdates.push(update);
      }
    });

    session.pendingTools.onToolCall((call) => {
      if (session.activeStep) {
        session.activeStep.onToolCall(call);
      } else {
        session.bufferedToolCalls.push(call);
      }
    });
  }

  private async createLiveSession(opencodeSessionId: string, req: RunTurnRequest): Promise<LiveSession> {
    const profile = await this.resolveProfile();
    const profileKey = profileIdentityKey(profile);
    const systemHash = fingerprintSystemPrompt(req.prompt);
    await ensureBridgeAgentFile(this.config.agentName, profile);
    const pendingTools = new PendingTools();
    const mcpServer = await OpenCodeMcpServer.start(req.tools, pendingTools, {
      maxOutputChars: this.config.maxMcpToolOutputChars,
    });

    // If forked from another live OpenCode session whose client supports native `session/fork`,
    // only share the handle when the source is idle (no pending tools) and matches profile & system prompt.
    if (req.sourceSessionId && req.sourceSessionId !== opencodeSessionId) {
      const source = this.live.get(this.key(req.sourceSessionId));
      const canShareFork =
        source &&
        !source.handle.client.isClosed &&
        source.handle.client.supportsFork &&
        !source.pendingTools.hasPending &&
        source.profileKey === profileKey &&
        source.history?.systemHash === systemHash;

      if (canShareFork) {
        try {
          const forked = await source.handle.client.forkSession({
            sessionId: source.agySessionId,
            cwd: this.cwd,
            mcpServers: [{ type: "http", name: "opencode", url: mcpServer.endpointUrl, headers: [] }],
          });
          source.handle.refCount += 1;
          const forkedSession: LiveSession = {
            opencodeSessionId,
            profileKey,
            handle: source.handle,
            mcpServer,
            pendingTools,
            agySessionId: forked.sessionId,
            currentModelId: source.currentModelId,
            currentEffort: source.currentEffort,
            history: source.history,
            bufferedUpdates: [],
            bufferedToolCalls: [],
          };
          this.attachPersistentSessionHandlers(forkedSession);
          return forkedSession;
        } catch {
          // Fallback cleanly to a fresh isolated session below.
        }
      }
    }

    const listeners = new Map<string, (update: AcpSessionUpdate) => void>();
    const client = await AgyAcpClient.start({
      config: this.config,
      profile,
      cwd: this.cwd,
      onUpdate: (sid, update) => {
        listeners.get(sid)?.(update);
      },
    });

    try {
      const systemAppend = extractSystemPrompt(req.prompt);
      const created = await client.newSession({
        cwd: this.cwd,
        mcpServers: [{ type: "http", name: "opencode", url: mcpServer.endpointUrl, headers: [] }],
        appendSystemPrompt: systemAppend,
      });

      const liveSession: LiveSession = {
        opencodeSessionId,
        profileKey,
        handle: { client, listeners, refCount: 1 },
        mcpServer,
        pendingTools,
        agySessionId: created.sessionId,
        bufferedUpdates: [],
        bufferedToolCalls: [],
      };
      this.attachPersistentSessionHandlers(liveSession);
      return liveSession;
    } catch (err) {
      client.close();
      await mcpServer.close();
      throw err;
    }
  }

  private async applyModelOptions(session: LiveSession, modelId: string, effort?: string): Promise<void> {
    if (session.currentModelId !== modelId) {
      // Surface model-switch failures rather than silently running on the wrong model.
      await session.handle.client.setConfigOption(session.agySessionId, "model", modelId);
      session.currentModelId = modelId;
    }
    if (effort && session.currentEffort !== effort) {
      await session.handle.client.setConfigOption(session.agySessionId, "thought_level", effort).catch(() => undefined);
      session.currentEffort = effort;
    }
  }

  private async resumeWaitingTurn(
    session: LiveSession,
    req: RunTurnRequest,
    toolResults: ReturnType<typeof extractTrailingToolResults>,
  ): Promise<void> {
    this.clearIdleTimer(session);
    session.mcpServer.updateTools(req.tools);
    await this.executeStep(session, req, () => {
      for (const tr of toolResults) {
        session.pendingTools.resolve(tr.toolCallId, tr.result);
      }
      // Only cancel truly orphaned pending calls (not buffered late calls that will be replayed).
      const bufferedIds = new Set(session.bufferedToolCalls.map((c) => c.callId));
      if (session.pendingTools.hasPending && bufferedIds.size === 0) {
        session.pendingTools.cancelAll("Tool call did not receive a result from OpenCode.");
      }
      return session.activePromptPromise ?? Promise.resolve();
    });
    if (this.live.get(this.key(session.opencodeSessionId)) === session) {
      session.history = {
        groups: fingerprintPrompt(req.prompt),
        systemHash: fingerprintSystemPrompt(req.prompt),
        expectingAssistantReply: !session.pendingTools.hasPending,
      };
    }
  }

  /**
   * Runs one OpenCode `LanguageModelV3` step against an active `agy acp` prompt turn:
   * - Replays any buffered updates/tool-calls that arrived between steps.
   * - Streams text/reasoning/usage updates into `req.emit`.
   * - Batches concurrent parallel tool calls arriving within `toolCallBatchMs`.
   * - Retires the session on abort so stale state is never reused.
   */
  private async executeStep(
    session: LiveSession,
    req: RunTurnRequest,
    startOrResume: () => Promise<void>,
  ): Promise<void> {
    const converter = createStreamConverter();
    let calledTools = false;
    let settled = false;
    let batchTimer: ReturnType<typeof setTimeout> | undefined;
    let maxBatchTimer: ReturnType<typeof setTimeout> | undefined;
    const stepDone = Promise.withResolvers<string>();

    const clearBatchTimers = () => {
      if (batchTimer) {
        clearTimeout(batchTimer);
        batchTimer = undefined;
      }
      if (maxBatchTimer) {
        clearTimeout(maxBatchTimer);
        maxBatchTimer = undefined;
      }
    };

    const settleToolCalls = () => {
      if (settled) return;
      clearBatchTimers();
      settled = true;
      session.activeStep = undefined;
      stepDone.resolve("tool-calls");
    };

    const handleUpdate = (update: AcpSessionUpdate) => {
      if (settled) {
        session.bufferedUpdates.push(update);
        return;
      }
      for (const part of converter.pushUpdate(update)) {
        req.emit(part);
      }
    };

    const handleToolCall = (call: DispatchedToolCall) => {
      if (settled) {
        session.bufferedToolCalls.push(call);
        return;
      }
      calledTools = true;
      for (const part of converter.pushToolCall(call)) {
        req.emit(part);
      }

      const batchMs = this.config.toolCallBatchMs;
      if (batchMs <= 0) {
        settleToolCalls();
        return;
      }

      if (batchTimer) clearTimeout(batchTimer);
      batchTimer = setTimeout(settleToolCalls, batchMs);
      if (!maxBatchTimer) {
        maxBatchTimer = setTimeout(settleToolCalls, Math.max(50, batchMs * 3));
      }
    };

    const onAbort = () => {
      if (settled) return;
      clearBatchTimers();
      settled = true;
      session.activeStep = undefined;
      session.handle.client.cancel(session.agySessionId);
      // Retire the aborted session so stale history / partial assistant state is never reused.
      void this.retire(session.opencodeSessionId);
      stepDone.reject(new Error("Request aborted"));
    };
    req.signal.addEventListener("abort", onAbort, { once: true });

    session.activeStep = {
      onUpdate: handleUpdate,
      onToolCall: handleToolCall,
    };

    // Replay any updates or late parallel tool calls buffered after the previous step settled.
    if (session.bufferedUpdates.length > 0) {
      const updates = session.bufferedUpdates.splice(0);
      for (const u of updates) handleUpdate(u);
    }
    if (session.bufferedToolCalls.length > 0) {
      const calls = session.bufferedToolCalls.splice(0);
      for (const c of calls) handleToolCall(c);
    }

    const promptPromise = startOrResume();
    promptPromise.then(
      () => {
        if (!settled) {
          clearBatchTimers();
          settled = true;
          session.activeStep = undefined;
          session.activePromptPromise = undefined;
          stepDone.resolve("end_turn");
        }
      },
      (err) => {
        if (!settled) {
          clearBatchTimers();
          settled = true;
          session.activeStep = undefined;
          session.activePromptPromise = undefined;
          stepDone.reject(err);
        }
      },
    );

    try {
      const stopReason = await stepDone.promise;
      for (const part of converter.finish(stopReason, calledTools)) {
        req.emit(part);
      }
    } finally {
      clearBatchTimers();
      req.signal.removeEventListener("abort", onAbort);
      session.activeStep = undefined;
    }
  }

  /**
   * Handles `compaction`, `generate`, or `title` requests:
   * - When `isBranch` and a live idle parent session exists with `supportsFork`, forks the parent
   *   session via `session/fork` to reuse prompt cache without polluting the primary session.
   * - Otherwise runs an isolated ephemeral `agy acp` session and closes it immediately after.
   */
  private async runBranchOrEphemeral(req: RunTurnRequest, isBranch: boolean): Promise<void> {
    const parent =
      isBranch && req.sourceSessionId ? this.live.get(this.key(req.sourceSessionId)) : undefined;

    if (
      parent &&
      !parent.handle.client.isClosed &&
      parent.handle.client.supportsFork &&
      !parent.pendingTools.hasPending
    ) {
      const forked = await parent.handle.client.forkSession({
        sessionId: parent.agySessionId,
        cwd: this.cwd,
        mcpServers: [],
      });
      const converter = createStreamConverter();
      parent.handle.listeners.set(forked.sessionId, (update) => {
        for (const part of converter.pushUpdate(update)) {
          req.emit(part);
        }
      });

      try {
        await parent.handle.client.setConfigOption(forked.sessionId, "model", req.modelId);
        if (req.effort) {
          await parent.handle.client
            .setConfigOption(forked.sessionId, "thought_level", req.effort)
            .catch(() => undefined);
        }

        const lastIdx = Math.max(0, req.prompt.length - 1);
        const blocks = appendTurnConstraints(convertPromptSliceToAcp(req.prompt, lastIdx), {
          toolChoice: req.toolChoice,
          responseFormat: req.responseFormat,
        });
        blocks.push({
          type: "text",
          text: "<turn_constraints>\nNo tools are available in this branch; respond directly with text only.\n</turn_constraints>",
        });

        const forkedResult = await new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            parent.handle.client.cancel(forked.sessionId);
            reject(new Error("Request aborted"));
          };
          req.signal.addEventListener("abort", onAbort, { once: true });

          parent.handle.client
            .prompt(forked.sessionId, blocks)
            .then((res) => {
              req.signal.removeEventListener("abort", onAbort);
              resolve(res.stopReason);
            })
            .catch((err) => {
              req.signal.removeEventListener("abort", onAbort);
              reject(err);
            });
        });

        for (const part of converter.finish(forkedResult, false)) {
          req.emit(part);
        }
      } finally {
        parent.handle.listeners.delete(forked.sessionId);
        await parent.handle.client.closeSession(forked.sessionId);
      }
      return;
    }

    // Ephemeral one-shot session (e.g. title generation or compaction without live idle parent)
    const profile = await this.resolveProfile();
    await ensureBridgeAgentFile(this.config.agentName, profile);
    const converter = createStreamConverter();
    let activeSid = "";
    const client = await AgyAcpClient.start({
      config: this.config,
      profile,
      cwd: this.cwd,
      onUpdate: (sid, update) => {
        if (sid !== activeSid) return;
        for (const part of converter.pushUpdate(update)) {
          req.emit(part);
        }
      },
    });

    try {
      const created = await client.newSession({
        cwd: this.cwd,
        mcpServers: [],
        appendSystemPrompt: extractSystemPrompt(req.prompt),
      });
      activeSid = created.sessionId;
      await client.setConfigOption(activeSid, "model", req.modelId);
      if (req.effort) {
        await client.setConfigOption(activeSid, "thought_level", req.effort).catch(() => undefined);
      }

      const blocks = appendTurnConstraints(convertPromptSliceToAcp(req.prompt, 0), {
        toolChoice: req.toolChoice,
        responseFormat: req.responseFormat,
      });
      const res = await client.prompt(activeSid, blocks);
      for (const part of converter.finish(res.stopReason, false)) {
        req.emit(part);
      }
      await client.closeSession(activeSid);
    } finally {
      client.close();
    }
  }
}
