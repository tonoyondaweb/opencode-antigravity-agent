import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider";
import { ensureBridgeAgentFile } from "./acp/agent-file.js";
import { AgyAcpClient } from "./acp/client.js";
import { classifyAgyError } from "./acp/errors.js";
import type { AcpPromptResult, AcpPromptUsage, AcpSessionResult, AcpSessionUpdate } from "./acp/types.js";
import {
  applyRuntimeOverrides,
  type PluginConfig,
  type ProfileConfig,
  type ProviderRuntimeOverrides,
} from "./config.js";
import {
  appendTurnConstraints,
  convertPromptSliceToAcp,
  diffSystemPrompt,
  extractSystemPrompt,
  extractSystemUpdatesAfterTrailingTools,
  extractSystemUpdatesSince,
  extractTrailingToolResults,
} from "./language-model/convert-prompt.js";
import { createStreamConverter } from "./language-model/convert-stream.js";
import type { RequestKind } from "./language-model/request-kind.js";
import { type DispatchedToolCall, PendingTools } from "./mcp/pending.js";
import { OpenCodeMcpServer } from "./mcp/server.js";
import type { SessionBindingStore } from "./session-store.js";
import {
  buildSessionHistoryRecord,
  decideSync,
  truncateHistoryToCheckpoint,
  type SessionHistoryRecord,
} from "./sync/decide.js";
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
  /** Optional `providers.<id>` runtime overrides from OpenCode's `aisdk.hook("sdk")`. */
  readonly overrides?: ProviderRuntimeOverrides;
}

export interface SessionManagerCallbacks {
  readonly onAuthError?: (err: unknown) => Promise<void> | void;
  readonly onTurnSuccess?: () => Promise<void> | void;
}

/**
 * Shared handle around an `AgyAcpClient` subprocess so forked sessions can share
 * a live process/KV-cache safely via ref-counting, closing the subprocess only when
 * the last attached session is retired.
 */
interface ClientHandle {
  readonly client: AgyAcpClient;
  readonly listeners: Map<string, (update: AcpSessionUpdate) => void>;
  readonly profileKey?: string;
  refCount: number;
}

interface ActiveStepHooks {
  readonly onUpdate: (update: AcpSessionUpdate) => void;
  readonly onToolCall: (call: DispatchedToolCall) => void;
}

interface StepCompletion {
  readonly stopReason: string;
  readonly usage?: AcpPromptUsage;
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
  initialSystemPrompt?: string;
  lastSystemPrompt?: string;
  history?: SessionHistoryRecord;
  lastTurnMessageId?: string;
  lastUsedTokens?: number;
  turnSteps?: number;
  turnEmittedOutputTokens?: number;
  turnEmittedReasoningTokens?: number;
  lastActiveAt: number;
  activePromptPromise?: Promise<AcpPromptResult | undefined>;
  activeStep?: ActiveStepHooks;
  readonly bufferedUpdates: AcpSessionUpdate[];
  readonly bufferedToolCalls: DispatchedToolCall[];
  idleTimer?: ReturnType<typeof setTimeout>;
}

function profileIdentityKey(profile: ProfileConfig, config?: PluginConfig): string {
  const edcSuffix = config?.excludeDefaultComponents ? "|edc=1" : "";
  const ppsSuffix = config?.processPerSession ? "|pps=1" : "";
  const eagerSuffix = config?.eagerMcpTools === false ? "|eager=0" : "";
  return `${profile.id}|${profile.authMode}|${profile.geminiDir ?? ""}|${profile.appDataDir ?? ""}|${profile.gcpProject ?? ""}|${profile.gcpLocation ?? ""}|${config?.agyPath ?? ""}|${config?.agentName ?? ""}${edcSuffix}${ppsSuffix}${eagerSuffix}`;
}

/**
 * Computes any incremental mid-conversation `system` messages that appeared between
 * the end of the last matched prompt group and `startIndex`.
 */
function extractBetweenTurnSystemUpdates(
  prompt: LanguageModelV3Prompt,
  startIndex: number,
): string[] {
  if (startIndex <= 0) return [];
  const groups = fingerprintPrompt(prompt);
  let prevEnd = 0;
  for (const g of groups) {
    if (g.end <= startIndex) {
      prevEnd = g.end;
    } else {
      break;
    }
  }
  if (prevEnd <= 0 || prevEnd >= startIndex) return [];
  return extractSystemUpdatesSince(prompt.slice(0, startIndex), prevEnd);
}

/**
 * Manages persistent `agy acp` sessions per `(opencodeSessionId, profile.id)` pair:
 * - Serializes overlapping turns per session to prevent subprocess/MCP leaks.
 * - Preserves live stateful Antigravity sessions across turns (cache-warm).
 * - Persists session bindings so idle-evicted, LRU-evicted, subagent, and restarted sessions
 *   reattach losslessly via `session/resume` with server-side KV cache intact.
 * - Buffers late parallel tool calls & updates arriving between steps so none are dropped.
 * - Uses `PendingTools` + local HTTP MCP server so OpenCode owns tool execution & permissions.
 * - Uses `SyncDecision` to detect OpenCode compaction / undo / base system-prompt / cross-provider switches.
 * - Uses native `session/fork` for primary forks and `compaction`/`generate` branches.
 */
export class SessionManager {
  private readonly live = new Map<string, LiveSession>();
  private readonly sessionLocks = new Map<string, Promise<void>>();
  private readonly sharedClients = new Map<string, ClientHandle>();
  private readonly startingClients = new Map<string, Promise<ClientHandle>>();

  constructor(
    private readonly config: PluginConfig,
    private readonly profile: ProfileConfig,
    private readonly cwd: string,
    private readonly resolveProfile: () => Promise<ProfileConfig> = async () => this.profile,
    private readonly bindingStore?: SessionBindingStore,
    private readonly callbacks?: SessionManagerCallbacks,
  ) {}

  private key(opencodeSessionId: string): string {
    return `${this.profile.id}::${opencodeSessionId}`;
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

  private scheduleIdleTimer(session: LiveSession): void {
    this.clearIdleTimer(session);
    if (this.config.idleTimeoutMs <= 0) return;
    const opencodeSessionId = session.opencodeSessionId;
    const k = this.key(opencodeSessionId);
    session.idleTimer = setTimeout(() => {
      void this.withSessionLock(k, async () => {
        if (this.live.get(k) !== session) return;
        if (session.activeStep || session.pendingTools.hasPending || session.activePromptPromise) return;
        await this.retireUnlocked(opencodeSessionId, false);
      }).catch(() => undefined);
    }, this.config.idleTimeoutMs);
    session.idleTimer.unref?.();
  }

  private async acquireClientHandle(
    effectiveConfig: PluginConfig,
    profile: ProfileConfig,
    profileKey: string,
    rpcTimeoutMs?: number,
    extraEnv?: Readonly<Record<string, string>>,
  ): Promise<ClientHandle> {
    if (!effectiveConfig.processPerSession) {
      const existing = this.sharedClients.get(profileKey);
      if (existing && !existing.client.isClosed) {
        existing.refCount += 1;
        return existing;
      }

      const inflight = this.startingClients.get(profileKey);
      if (inflight) {
        const started = await inflight;
        if (!started.client.isClosed) {
          started.refCount += 1;
          return started;
        }
      }

      const startPromise = (async (): Promise<ClientHandle> => {
        const listeners = new Map<string, (update: AcpSessionUpdate) => void>();
        let handleRef: ClientHandle | undefined;
        const client = await AgyAcpClient.start({
          config: effectiveConfig,
          profile,
          cwd: this.cwd,
          rpcTimeoutMs,
          extraEnv,
          onUpdate: (sid, update) => {
            listeners.get(sid)?.(update);
          },
          onExit: () => {
            if (handleRef && this.sharedClients.get(profileKey) === handleRef) {
              this.sharedClients.delete(profileKey);
            }
          },
        });
        const handle: ClientHandle = { client, listeners, profileKey, refCount: 0 };
        handleRef = handle;
        this.sharedClients.set(profileKey, handle);
        return handle;
      })();

      this.startingClients.set(profileKey, startPromise);
      try {
        const handle = await startPromise;
        handle.refCount += 1;
        return handle;
      } finally {
        if (this.startingClients.get(profileKey) === startPromise) {
          this.startingClients.delete(profileKey);
        }
      }
    }

    const listeners = new Map<string, (update: AcpSessionUpdate) => void>();
    const client = await AgyAcpClient.start({
      config: effectiveConfig,
      profile,
      cwd: this.cwd,
      rpcTimeoutMs,
      extraEnv,
      onUpdate: (sid, update) => {
        listeners.get(sid)?.(update);
      },
    });
    return { client, listeners, refCount: 1 };
  }

  private releaseClientHandle(handle: ClientHandle): void {
    handle.refCount = Math.max(0, handle.refCount - 1);
    if (handle.refCount === 0) {
      if (handle.profileKey && this.sharedClients.get(handle.profileKey) === handle) {
        this.sharedClients.delete(handle.profileKey);
      }
      handle.client.close();
    }
  }

  private async persistBinding(session: LiveSession): Promise<void> {
    if (!this.bindingStore || !session.history) return;
    await this.bindingStore.set(this.profile.id, {
      version: 1,
      opencodeSessionId: session.opencodeSessionId,
      agySessionId: session.agySessionId,
      profileKey: session.profileKey,
      cwd: this.cwd,
      history: session.history,
      lastUsedTokens: session.lastUsedTokens,
      ...(session.mcpServer.port > 0 ? { mcpPort: session.mcpServer.port } : {}),
      ...(session.initialSystemPrompt !== undefined ? { initialSystemPrompt: session.initialSystemPrompt } : {}),
      ...(session.lastSystemPrompt !== undefined ? { lastSystemPrompt: session.lastSystemPrompt } : {}),
      updatedAt: Date.now(),
    });
  }

  private async deleteBinding(opencodeSessionId: string): Promise<void> {
    await this.bindingStore?.delete(this.profile.id, opencodeSessionId);
  }

  async clearBindings(): Promise<void> {
    await this.bindingStore?.clearProfile(this.profile.id);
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
    this.releaseClientHandle(session.handle);
    await session.mcpServer.close();
  }

  private async evictIdleSessionsOverCap(keepKey: string): Promise<void> {
    const cap = this.config.maxResidentSessions;
    if (cap <= 0 || this.live.size <= cap) return;

    const candidates: Array<[string, LiveSession]> = [];
    for (const [k, s] of this.live.entries()) {
      if (k === keepKey) continue;
      if (this.sessionLocks.has(k)) continue;
      if (s.activeStep || s.activePromptPromise || s.pendingTools.hasPending) continue;
      candidates.push([k, s]);
    }
    candidates.sort((a, b) => a[1].lastActiveAt - b[1].lastActiveAt);

    for (const [k, s] of candidates) {
      if (this.live.size <= cap) break;
      await this.withSessionLock(k, async () => {
        if (this.live.get(k) !== s) return;
        if (s.activeStep || s.activePromptPromise || s.pendingTools.hasPending) return;
        await this.retireUnlocked(s.opencodeSessionId, false);
      }).catch(() => undefined);
    }
  }

  markIdle(opencodeSessionId: string): void {
    const k = this.key(opencodeSessionId);
    const session = this.live.get(k);
    if (!session || session.activeStep) return;

    // If OpenCode transitions the session to idle while pending tool calls or an active prompt
    // remain unresolved in `agy acp`, that turn was interrupted/abandoned. Cancel and retire
    // immediately so the worker subprocess cannot leak indefinitely as an un-reapable zombie.
    if (session.pendingTools.hasPending || session.activePromptPromise) {
      this.clearIdleTimer(session);
      void this.withSessionLock(k, async () => {
        if (this.live.get(k) !== session || session.activeStep) return;
        if (!session.pendingTools.hasPending && !session.activePromptPromise) return;
        session.pendingTools.cancelAll("Session became idle with unresolved tool calls.");
        session.handle.client.cancel(session.agySessionId);
        await this.retireUnlocked(opencodeSessionId, true);
      }).catch(() => undefined);
      return;
    }

    this.scheduleIdleTimer(session);
  }

  private async retireUnlocked(opencodeSessionId: string, dropBinding = false): Promise<void> {
    const k = this.key(opencodeSessionId);
    const session = this.live.get(k);
    if (session) {
      this.live.delete(k);
      await this.releaseSession(session, "Session closed.");
    }
    if (dropBinding) {
      await this.deleteBinding(opencodeSessionId);
    }
  }

  async retire(opencodeSessionId: string, options?: { readonly dropBinding?: boolean }): Promise<void> {
    const k = this.key(opencodeSessionId);
    await this.withSessionLock(k, () => this.retireUnlocked(opencodeSessionId, options?.dropBinding ?? false));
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
    for (const [key, handle] of [...this.sharedClients.entries()]) {
      this.sharedClients.delete(key);
      handle.client.close();
    }
  }

  async runTurn(req: RunTurnRequest): Promise<void> {
    const isBranch = req.kind === "compaction" || req.kind === "generate";
    const isPrimary = req.kind === "primary" && Boolean(req.opencodeSessionId);

    try {
      if (req.kind === "compaction" && req.sourceSessionId) {
        const sourceSessionId = req.sourceSessionId;
        const k = this.key(sourceSessionId);
        await this.withSessionLock(k, () => this.runCompactionLocked(sourceSessionId, k, req));
      } else if (!isPrimary) {
        // Ephemeral / branch execution (generate, title, standalone compaction, or no sessionId)
        await this.runBranchOrEphemeral(req, isBranch);
      } else {
        const opencodeSessionId = req.opencodeSessionId!;
        const k = this.key(opencodeSessionId);
        await this.withSessionLock(k, () => this.runPrimaryTurnLocked(opencodeSessionId, k, req));
      }
      await this.callbacks?.onTurnSuccess?.();
    } catch (err) {
      const classified = classifyAgyError(err);
      if (classified.kind === "auth" || classified.kind === "missing_binary") {
        await this.callbacks?.onAuthError?.(err);
      }
      throw err;
    }
  }

  private async runPrimaryTurnLocked(
    opencodeSessionId: string,
    k: string,
    req: RunTurnRequest,
  ): Promise<void> {
    let session = this.live.get(k);

    if (session?.handle.client.isClosed) {
      await this.retireUnlocked(opencodeSessionId, false);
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
      await this.retireUnlocked(opencodeSessionId, true);
      session = undefined;
    }

    // Decide whether to continue the live session, rewind via native per-turn fork, or rotate
    let sync = decideSync(req.prompt, session?.history);
    let allowResume = true;
    if (session && sync.kind === "rewind") {
      const rewound = await this.tryRewindLiveSession(session, sync.forkMessageId, sync.checkpointGroupCount);
      if (rewound) {
        sync = decideSync(req.prompt, session.history);
      } else {
        await this.retireUnlocked(opencodeSessionId, true);
        session = undefined;
        allowResume = false;
      }
    } else if (session && (sync.kind === "changed" || sync.kind === "fresh")) {
      await this.retireUnlocked(opencodeSessionId, true);
      session = undefined;
      allowResume = false;
    }

    if (!session) {
      session = await this.createLiveSession(opencodeSessionId, req, true, allowResume);
      this.live.set(k, session);
      // If createLiveSession adopted a resumed or forked session with inherited history, recompute sync against it.
      // If the adopted session can rewind cleanly via per-turn fork, apply that before falling back to rotation.
      if (session.history) {
        sync = decideSync(req.prompt, session.history);
        if (sync.kind === "rewind") {
          const rewound = await this.tryRewindLiveSession(session, sync.forkMessageId, sync.checkpointGroupCount);
          if (rewound) {
            sync = decideSync(req.prompt, session.history);
          } else {
            await this.retireUnlocked(opencodeSessionId, true);
            session = await this.createLiveSession(opencodeSessionId, req, false, false);
            this.live.set(k, session);
            sync = decideSync(req.prompt, undefined);
          }
        } else if (sync.kind === "changed" || sync.kind === "fresh") {
          await this.retireUnlocked(opencodeSessionId, true);
          session = await this.createLiveSession(opencodeSessionId, req, false, false);
          this.live.set(k, session);
          sync = decideSync(req.prompt, undefined);
        }
      }
      await this.evictIdleSessionsOverCap(k);
    } else {
      this.clearIdleTimer(session);
      session.lastActiveAt = Date.now();
      session.mcpServer.updateTools(req.tools);
    }

    await this.applyModelOptions(session, req.modelId, req.effort);
    const startIndex = session.history ? sync.start : 0;
    const betweenSystemUpdates = session.history
      ? extractBetweenTurnSystemUpdates(req.prompt, startIndex)
      : [];
    const inlineSystemUpdates = [...betweenSystemUpdates];
    const currentBaseSystem = extractSystemPrompt(req.prompt);
    if (
      session.history &&
      (sync.kind === "continue" || sync.kind === "catch-up") &&
      sync.systemChanged
    ) {
      if (currentBaseSystem) {
        const systemDelta = diffSystemPrompt(
          session.lastSystemPrompt ?? session.initialSystemPrompt,
          currentBaseSystem,
        );
        if (systemDelta) {
          inlineSystemUpdates.unshift(systemDelta);
        }
      }
    }
    const blocks = appendTurnConstraints(
      convertPromptSliceToAcp(
        req.prompt,
        startIndex,
        undefined,
        inlineSystemUpdates.length > 0 ? inlineSystemUpdates : undefined,
      ),
      {
        toolChoice: req.toolChoice,
        responseFormat: req.responseFormat,
      },
    );

    session.turnSteps = 0;
    session.turnEmittedOutputTokens = 0;
    session.turnEmittedReasoningTokens = 0;
    session.lastTurnMessageId = undefined;

    await this.executeStep(session, req, () => {
      session!.activePromptPromise = session!.handle.client.prompt(session!.agySessionId, blocks);
      return session!.activePromptPromise;
    });

    if (this.live.get(k) === session) {
      session.lastActiveAt = Date.now();
      if (currentBaseSystem !== undefined) {
        session.lastSystemPrompt = currentBaseSystem;
      }
      session.history = buildSessionHistoryRecord(req.prompt, session.history, {
        expectingAssistantReply: !session.pendingTools.hasPending,
        lastTurnMessageId: session.lastTurnMessageId,
      });
      await this.persistBinding(session);
      if (!session.pendingTools.hasPending && !session.activePromptPromise) {
        this.scheduleIdleTimer(session);
      }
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

  private async createLiveSession(
    opencodeSessionId: string,
    req: RunTurnRequest,
    allowFork = true,
    allowResume = true,
  ): Promise<LiveSession> {
    const baseProfile = await this.resolveProfile();
    const effective = applyRuntimeOverrides(this.config, baseProfile, req.overrides);
    const profile = effective.profile;
    const effectiveConfig = effective.config;
    const profileKey = profileIdentityKey(profile, effectiveConfig);
    await ensureBridgeAgentFile(effectiveConfig.agentName, profile, {
      excludeDefaultComponents: effectiveConfig.excludeDefaultComponents,
    });
    const persistedCandidate =
      allowResume && this.bindingStore
        ? await this.bindingStore.get(this.profile.id, opencodeSessionId)
        : undefined;
    const reusablePersisted =
      persistedCandidate &&
      persistedCandidate.profileKey === profileKey &&
      persistedCandidate.cwd === this.cwd
        ? persistedCandidate
        : undefined;

    const pendingTools = new PendingTools();
    const mcpServer = await OpenCodeMcpServer.start(req.tools, pendingTools, {
      maxOutputChars: effectiveConfig.maxMcpToolOutputChars,
      preferredPort: reusablePersisted?.mcpPort,
      eagerTools: effectiveConfig.eagerMcpTools,
    });

    // 1. Live fork fast path: if forked from another live idle OpenCode session on the same profile.
    if (allowFork && req.sourceSessionId && req.sourceSessionId !== opencodeSessionId) {
      const source = this.live.get(this.key(req.sourceSessionId));
      const canShareFork =
        source &&
        !source.handle.client.isClosed &&
        source.handle.client.supportsFork &&
        !source.pendingTools.hasPending &&
        !source.activePromptPromise &&
        source.profileKey === profileKey;

      if (canShareFork) {
        try {
          const forked = await source.handle.client.forkSession({
            sessionId: source.agySessionId,
            cwd: this.cwd,
            mcpServers: [{ type: "http", name: "opencode", url: mcpServer.endpointUrl, headers: [] }],
          });
          await this.ensureDefaultSessionMode(source.handle.client, forked.sessionId, forked);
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
            initialSystemPrompt: source.initialSystemPrompt,
            lastSystemPrompt: source.lastSystemPrompt ?? source.initialSystemPrompt,
            history: source.history,
            lastUsedTokens: source.lastUsedTokens,
            lastActiveAt: Date.now(),
            bufferedUpdates: [],
            bufferedToolCalls: [],
          };
          this.attachPersistentSessionHandlers(forkedSession);
          return forkedSession;
        } catch {
          // Fallback cleanly below.
        }
      }
    }

    let handle: ClientHandle | undefined;
    try {
      handle = await this.acquireClientHandle(
        effectiveConfig,
        profile,
        profileKey,
        effective.rpcTimeoutMs,
        effective.extraEnv,
      );
      const client = handle.client;

      const mcpServers = [{ type: "http" as const, name: "opencode", url: mcpServer.endpointUrl, headers: [] }];

      // 2. Persisted binding fast path: reattach an evicted/restarted session via `session/resume`,
      //    or resume + per-turn `session/fork` when OpenCode rewound/edited an earlier turn.
      if (allowResume && client.supportsResume && reusablePersisted) {
        const resumeSync = decideSync(req.prompt, reusablePersisted.history);
        if (resumeSync.kind === "continue" || resumeSync.kind === "catch-up") {
          const resumeSystemAppend = reusablePersisted.initialSystemPrompt ?? extractSystemPrompt(req.prompt);
          try {
            const resumed = await client.resumeSession({
              sessionId: reusablePersisted.agySessionId,
              cwd: this.cwd,
              mcpServers,
              appendSystemPrompt: resumeSystemAppend,
            });
            const resumedId = resumed.sessionId || reusablePersisted.agySessionId;
            await this.ensureDefaultSessionMode(client, resumedId, resumed);
            const resumedSession: LiveSession = {
              opencodeSessionId,
              profileKey,
              handle,
              mcpServer,
              pendingTools,
              agySessionId: resumedId,
              initialSystemPrompt: resumeSystemAppend,
              lastSystemPrompt: reusablePersisted.lastSystemPrompt ?? resumeSystemAppend,
              history: reusablePersisted.history,
              lastUsedTokens: reusablePersisted.lastUsedTokens,
              lastActiveAt: Date.now(),
              bufferedUpdates: [],
              bufferedToolCalls: [],
            };
            this.attachPersistentSessionHandlers(resumedSession);
            return resumedSession;
          } catch {
            // Session no longer exists on disk -> fall through to session/new on the same client.
            await this.deleteBinding(opencodeSessionId);
          }
        } else if (resumeSync.kind === "rewind" && client.supportsFork && reusablePersisted.history) {
          const resumeSystemAppend = reusablePersisted.initialSystemPrompt ?? extractSystemPrompt(req.prompt);
          try {
            await client.resumeSession({
              sessionId: reusablePersisted.agySessionId,
              cwd: this.cwd,
              mcpServers: [],
              appendSystemPrompt: resumeSystemAppend,
            });
            try {
              const forked = await client.forkSession({
                sessionId: reusablePersisted.agySessionId,
                cwd: this.cwd,
                mcpServers,
                forkMessageId: resumeSync.forkMessageId,
              });
              await client.closeSession(reusablePersisted.agySessionId);
              await this.ensureDefaultSessionMode(client, forked.sessionId, forked);
              const rewoundSession: LiveSession = {
                opencodeSessionId,
                profileKey,
                handle,
                mcpServer,
                pendingTools,
                agySessionId: forked.sessionId,
                initialSystemPrompt: resumeSystemAppend,
                lastSystemPrompt: reusablePersisted.lastSystemPrompt ?? resumeSystemAppend,
                history: truncateHistoryToCheckpoint(
                  reusablePersisted.history,
                  resumeSync.checkpointGroupCount,
                ),
                lastUsedTokens: reusablePersisted.lastUsedTokens,
                lastActiveAt: Date.now(),
                bufferedUpdates: [],
                bufferedToolCalls: [],
              };
              this.attachPersistentSessionHandlers(rewoundSession);
              return rewoundSession;
            } catch {
              await client.closeSession(reusablePersisted.agySessionId);
            }
          } catch {
            await this.deleteBinding(opencodeSessionId);
          }
        }
      }

      // 3. Cold fork fast path: if forked from a persisted (evicted/restarted) parent session.
      if (
        allowFork &&
        req.sourceSessionId &&
        req.sourceSessionId !== opencodeSessionId &&
        client.supportsResume &&
        client.supportsFork &&
        this.bindingStore
      ) {
        const persistedSource = await this.bindingStore.get(this.profile.id, req.sourceSessionId);
        if (
          persistedSource &&
          persistedSource.profileKey === profileKey &&
          persistedSource.cwd === this.cwd
        ) {
          try {
            await client.resumeSession({
              sessionId: persistedSource.agySessionId,
              cwd: this.cwd,
              mcpServers: [],
            });
            try {
              const forked = await client.forkSession({
                sessionId: persistedSource.agySessionId,
                cwd: this.cwd,
                mcpServers,
              });
              await client.closeSession(persistedSource.agySessionId);
              await this.ensureDefaultSessionMode(client, forked.sessionId, forked);
              const forkedSession: LiveSession = {
                opencodeSessionId,
                profileKey,
                handle,
                mcpServer,
                pendingTools,
                agySessionId: forked.sessionId,
                initialSystemPrompt: persistedSource.initialSystemPrompt,
                lastSystemPrompt: persistedSource.lastSystemPrompt ?? persistedSource.initialSystemPrompt,
                history: persistedSource.history,
                lastUsedTokens: persistedSource.lastUsedTokens,
                lastActiveAt: Date.now(),
                bufferedUpdates: [],
                bufferedToolCalls: [],
              };
              this.attachPersistentSessionHandlers(forkedSession);
              return forkedSession;
            } catch {
              await client.closeSession(persistedSource.agySessionId);
            }
          } catch {
            // Fall through to session/new on the same client.
          }
        }
      }

      // 4. Fresh `session/new`.
      const systemAppend = extractSystemPrompt(req.prompt);
      const created = await client.newSession({
        cwd: this.cwd,
        mcpServers,
        appendSystemPrompt: systemAppend,
      });
      await this.ensureDefaultSessionMode(client, created.sessionId, created);

      const liveSession: LiveSession = {
        opencodeSessionId,
        profileKey,
        handle,
        mcpServer,
        pendingTools,
        agySessionId: created.sessionId,
        initialSystemPrompt: systemAppend,
        lastSystemPrompt: systemAppend,
        lastActiveAt: Date.now(),
        bufferedUpdates: [],
        bufferedToolCalls: [],
      };
      this.attachPersistentSessionHandlers(liveSession);
      return liveSession;
    } catch (err) {
      if (handle) {
        this.releaseClientHandle(handle);
      }
      await mcpServer.close();
      throw err;
    }
  }

  /**
   * Ensures `agy acp` stays locked to `"default"` mode so Antigravity's built-in `plan` /
   * `auto` / `accept-edits` mode prompts never compete with OpenCode's own `build`/`plan` modes.
   */
  private async ensureDefaultSessionMode(
    client: AgyAcpClient,
    sessionId: string,
    sessionResult?: AcpSessionResult,
  ): Promise<void> {
    const modeId = sessionResult?.modes?.currentModeId;
    if (modeId && modeId !== "default") {
      await client.setMode(sessionId, "default").catch(() => undefined);
    }
  }

  /**
   * Rewinds a live idle ACP session back to a recorded per-turn `messageId` checkpoint via
   * native `session/fork` (`_meta.jetbrains.air.fork`), preserving the structured Antigravity
   * trajectory without flattening history into `<conversation_context>`.
   */
  private async tryRewindLiveSession(
    session: LiveSession,
    forkMessageId: string,
    checkpointGroupCount: number,
  ): Promise<boolean> {
    if (
      session.handle.client.isClosed ||
      !session.handle.client.supportsFork ||
      session.pendingTools.hasPending ||
      session.activePromptPromise ||
      !session.history
    ) {
      return false;
    }

    const oldSessionId = session.agySessionId;
    try {
      const forked = await session.handle.client.forkSession({
        sessionId: oldSessionId,
        cwd: this.cwd,
        mcpServers: [{ type: "http", name: "opencode", url: session.mcpServer.endpointUrl, headers: [] }],
        forkMessageId,
      });
      await this.ensureDefaultSessionMode(session.handle.client, forked.sessionId, forked);

      session.handle.listeners.delete(oldSessionId);
      session.agySessionId = forked.sessionId;
      session.currentModelId = undefined;
      session.currentEffort = undefined;
      session.lastTurnMessageId = undefined;
      session.bufferedUpdates.length = 0;
      session.bufferedToolCalls.length = 0;
      session.history = truncateHistoryToCheckpoint(session.history, checkpointGroupCount);
      this.attachPersistentSessionHandlers(session);
      await session.handle.client.closeSession(oldSessionId);
      return true;
    } catch {
      return false;
    }
  }

  private async applyModelOptions(session: LiveSession, modelId: string, effort?: string): Promise<void> {
    if (session.currentModelId !== modelId) {
      // Surface model-switch failures rather than silently running on the wrong model.
      await session.handle.client.setConfigOption(session.agySessionId, "model", modelId);
      session.currentModelId = modelId;
      // Reset cached effort on model change so the new model receives its own effort cleanly.
      session.currentEffort = undefined;
    }
    if (effort && session.currentEffort !== effort) {
      try {
        await session.handle.client.setConfigOption(session.agySessionId, "thought_level", effort);
        session.currentEffort = effort;
      } catch {
        // Ignore unsupported thought_level for this model without caching a rejected value.
      }
    }
  }

  private async resumeWaitingTurn(
    session: LiveSession,
    req: RunTurnRequest,
    toolResults: ReturnType<typeof extractTrailingToolResults>,
  ): Promise<void> {
    this.clearIdleTimer(session);
    session.lastActiveAt = Date.now();
    session.mcpServer.updateTools(req.tools);

    // If OpenCode appended mid-turn system updates after the tool results (e.g. Code Mode catalog
    // or browser tab updates), attach them to the last tool result so the live model sees them
    // without killing the paused session.
    const trailingSysUpdates = extractSystemUpdatesAfterTrailingTools(req.prompt);
    const effectiveResults =
      trailingSysUpdates.length > 0 && toolResults.length > 0
        ? toolResults.map((tr, idx) => {
            if (idx !== toolResults.length - 1) return tr;
            return {
              ...tr,
              result: {
                ...tr.result,
                content: [
                  ...tr.result.content,
                  {
                    type: "text" as const,
                    text: `\n\n<system-update>\n${trailingSysUpdates.join("\n\n")}\n</system-update>`,
                  },
                ],
              },
            };
          })
        : toolResults;

    await this.executeStep(session, req, (replayedCallIds) => {
      for (const tr of effectiveResults) {
        session.pendingTools.resolve(tr.toolCallId, tr.result);
      }
      // Cancel only truly orphaned pending calls, preserving late buffered calls that are about to be replayed.
      if (session.pendingTools.hasPending) {
        session.pendingTools.cancelExcept(replayedCallIds, "Tool call did not receive a result from OpenCode.");
      }
      return session.activePromptPromise ?? Promise.resolve(undefined);
    });
    if (this.live.get(this.key(session.opencodeSessionId)) === session) {
      session.lastActiveAt = Date.now();
      session.history = buildSessionHistoryRecord(req.prompt, session.history, {
        expectingAssistantReply: !session.pendingTools.hasPending,
        lastTurnMessageId: session.lastTurnMessageId,
      });
      await this.persistBinding(session);
      if (!session.pendingTools.hasPending && !session.activePromptPromise) {
        this.scheduleIdleTimer(session);
      }
    }
  }

  /**
   * Runs one OpenCode `LanguageModelV3` step against an active `agy acp` prompt turn:
   * - Replays any buffered updates/tool-calls that arrived between steps.
   * - Streams text/reasoning/usage updates into `req.emit`.
   * - Batches concurrent parallel tool calls arriving within `toolCallBatchMs`.
   * - Propagates real `session/prompt` `stopReason` and `usage` (including cache read/write).
   * - Retires the session on abort so stale state is never reused.
   */
  private async executeStep(
    session: LiveSession,
    req: RunTurnRequest,
    startOrResume: (replayedCallIds: ReadonlySet<string>) => Promise<AcpPromptResult | undefined>,
  ): Promise<void> {
    const converter = createStreamConverter({
      initialUsedTokens: session.lastUsedTokens,
      priorTurnSteps: session.turnSteps,
      priorTurnOutputTokens: session.turnEmittedOutputTokens,
      priorTurnReasoningTokens: session.turnEmittedReasoningTokens,
    });
    let calledTools = false;
    let settled = false;
    let batchTimer: ReturnType<typeof setTimeout> | undefined;
    let maxBatchTimer: ReturnType<typeof setTimeout> | undefined;
    const stepDone = Promise.withResolvers<StepCompletion>();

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
      stepDone.resolve({ stopReason: "tool-calls" });
    };

    const handleUpdate = (update: AcpSessionUpdate) => {
      if (settled) {
        session.bufferedUpdates.push(update);
        return;
      }
      if (
        (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") &&
        typeof update.messageId === "string" &&
        update.messageId.length > 0
      ) {
        session.lastTurnMessageId = update.messageId;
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
      // Retire the aborted session and drop its binding so stale/partial state is never reused.
      void this.retireUnlocked(session.opencodeSessionId, true).catch(() => undefined);
      stepDone.reject(new Error("Request aborted"));
    };

    if (req.signal.aborted) {
      onAbort();
      await stepDone.promise;
      return;
    }

    req.signal.addEventListener("abort", onAbort, { once: true });

    session.activeStep = {
      onUpdate: handleUpdate,
      onToolCall: handleToolCall,
    };

    // Snapshot buffered updates/tool-calls BEFORE startOrResume so resumeWaitingTurn can
    // preserve replayed call IDs while cancelling orphaned pending calls, and so batchMs <= 0
    // cannot settle the step before startOrResume resolves incoming tool results.
    const replayedUpdates = session.bufferedUpdates.splice(0);
    const replayedCalls = session.bufferedToolCalls.splice(0);
    const replayedCallIds = new Set(replayedCalls.map((c) => c.callId));

    const promptPromise = startOrResume(replayedCallIds);

    for (const u of replayedUpdates) handleUpdate(u);
    for (const c of replayedCalls) handleToolCall(c);
    promptPromise.then(
      (res) => {
        if (!settled) {
          clearBatchTimers();
          settled = true;
          session.activeStep = undefined;
          session.activePromptPromise = undefined;
          stepDone.resolve({
            stopReason: res?.stopReason ?? "end_turn",
            usage: res?.usage,
          });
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
      const completion = await stepDone.promise;
      const finishParts = converter.finish(completion.stopReason, calledTools, completion.usage);
      for (const part of finishParts) {
        req.emit(part);
      }
      const finishPart = finishParts.find((p) => p.type === "finish");
      if (calledTools) {
        session.turnSteps = (session.turnSteps ?? 0) + 1;
        if (finishPart && finishPart.type === "finish") {
          session.turnEmittedOutputTokens =
            (session.turnEmittedOutputTokens ?? 0) + (finishPart.usage.outputTokens.total ?? 0);
          session.turnEmittedReasoningTokens =
            (session.turnEmittedReasoningTokens ?? 0) + (finishPart.usage.outputTokens.reasoning ?? 0);
        }
      } else {
        session.turnSteps = 0;
        session.turnEmittedOutputTokens = 0;
        session.turnEmittedReasoningTokens = 0;
      }
      const latestUsed = converter.getLatestUsedTokens();
      if (latestUsed > 0) {
        session.lastUsedTokens = latestUsed;
      }
    } finally {
      clearBatchTimers();
      req.signal.removeEventListener("abort", onAbort);
      session.activeStep = undefined;
    }
  }

  private buildBranchBlocks(
    req: RunTurnRequest,
    parentHistory: SessionHistoryRecord | undefined,
    branchSystemHash: string | undefined,
  ) {
    const lastIdx = Math.max(0, req.prompt.length - 1);
    let startIdx = lastIdx;
    if (req.kind === "compaction" && parentHistory) {
      // Forward any intermediate turns (e.g. from another provider) appended after `parentHistory`,
      // while ignoring the compaction agent's different system prompt. If older tool outputs were
      // pruned by OpenCode before compaction, fall back to `lastIdx` so the warm parent history is reused.
      const sync = decideSync(req.prompt, { ...parentHistory, systemHash: undefined });
      if (sync.kind === "continue" || sync.kind === "catch-up") {
        startIdx = Math.min(sync.start, lastIdx);
      }
    }
    const betweenSystemUpdates =
      startIdx > 0 ? extractBetweenTurnSystemUpdates(req.prompt, startIdx) : undefined;
    const blocks = appendTurnConstraints(
      convertPromptSliceToAcp(req.prompt, startIdx, undefined, betweenSystemUpdates),
      {
        toolChoice: req.toolChoice,
        responseFormat: req.responseFormat,
      },
    );
    if (req.kind === "compaction" && branchSystemHash && branchSystemHash !== parentHistory?.systemHash) {
      const compactionSystem = extractSystemPrompt(req.prompt);
      if (compactionSystem) {
        blocks.unshift({
          type: "text",
          text: `<compaction_instructions>\n${compactionSystem}\n</compaction_instructions>`,
        });
      }
    }
    blocks.push({
      type: "text",
      text: "<turn_constraints>\nNo tools are available in this branch; respond directly with text only.\n</turn_constraints>",
    });
    return blocks;
  }

  private runCancellablePrompt(
    client: AgyAcpClient,
    sessionId: string,
    blocks: ReturnType<typeof appendTurnConstraints>,
    signal: AbortSignal,
  ): Promise<AcpPromptResult> {
    return new Promise<AcpPromptResult>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Request aborted"));
        return;
      }
      const onAbort = () => {
        client.cancel(sessionId);
        reject(new Error("Request aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      client
        .prompt(sessionId, blocks)
        .then((res) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        })
        .catch((err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        });
    });
  }

  /**
   * Runs `compaction` in-place on the parent `agySessionId` (never calling `session/fork`),
   * then retires the pre-compaction session and drops its binding:
   * - Antigravity/Cloud Code routes prompt KV caches by backend `sessionID`; `session/fork`
   *   creates a new `sessionID` and consistently yields 0% cache hit on Gemini (~5% on Claude),
   *   whereas prompting in-place on the live or resumed `agySessionId` achieves ~86-97% cache hit.
   * - Because OpenCode replaces the conversation history immediately after compaction, the
   *   pre-compaction ACP session is terminal and can be retired right away (freeing worker memory
   *   and preventing stale `session/resume` attempts on the next turn).
   */
  private async runCompactionLocked(
    sourceSessionId: string,
    k: string,
    req: RunTurnRequest,
  ): Promise<void> {
    if (req.signal.aborted) {
      throw new Error("Request aborted");
    }

    const baseProfile = await this.resolveProfile();
    const effective = applyRuntimeOverrides(this.config, baseProfile, req.overrides);
    const profile = effective.profile;
    const effectiveConfig = effective.config;
    const profileKey = profileIdentityKey(profile, effectiveConfig);
    const systemHash = fingerprintSystemPrompt(req.prompt);

    let parent = this.live.get(k);
    if (parent?.handle.client.isClosed) {
      await this.retireUnlocked(sourceSessionId, false);
      parent = undefined;
    }

    // 1. Live in-place compaction fast path (same `agySessionId` + same `mcpServers` -> warm KV cache).
    if (
      parent &&
      !parent.pendingTools.hasPending &&
      !parent.activePromptPromise &&
      parent.profileKey === profileKey
    ) {
      this.clearIdleTimer(parent);
      parent.activeStep = undefined;
      parent.bufferedUpdates.length = 0;
      parent.bufferedToolCalls.length = 0;

      const converter = createStreamConverter({ initialUsedTokens: parent.lastUsedTokens });
      parent.pendingTools.onToolCall((call) => {
        // Keep the parent's MCP server attached so tool declarations remain identical for KV cache
        // affinity, while immediately rejecting any stray tool invocation during compaction.
        parent!.pendingTools.resolve(call.callId, {
          content: [
            {
              type: "text",
              text: "Tools are disabled during compaction. Do not invoke any tools; output the compaction summary directly as plain text.",
            },
          ],
          isError: true,
        });
      });
      parent.handle.listeners.set(parent.agySessionId, (update) => {
        for (const part of converter.pushUpdate(update)) {
          req.emit(part);
        }
      });

      try {
        await this.applyModelOptions(parent, req.modelId, req.effort);
        const blocks = this.buildBranchBlocks(req, parent.history, systemHash);
        const res = await this.runCancellablePrompt(
          parent.handle.client,
          parent.agySessionId,
          blocks,
          req.signal,
        );
        for (const part of converter.finish(res.stopReason, false, res.usage)) {
          req.emit(part);
        }
        return;
      } finally {
        await this.retireUnlocked(sourceSessionId, true);
      }
    }

    // 2. Persisted in-place compaction path (`session/resume` on the same `agySessionId` without forking)
    //    or isolated ephemeral fallback if no compatible persisted binding exists.
    await ensureBridgeAgentFile(effectiveConfig.agentName, profile, {
      excludeDefaultComponents: effectiveConfig.excludeDefaultComponents,
    });
    const persistedParent = this.bindingStore
      ? await this.bindingStore.get(this.profile.id, sourceSessionId)
      : undefined;

    const converter = createStreamConverter({ initialUsedTokens: persistedParent?.lastUsedTokens });
    let activeSid = "";
    let resumedExisting = false;
    const handle = await this.acquireClientHandle(
      effectiveConfig,
      profile,
      profileKey,
      effective.rpcTimeoutMs,
      effective.extraEnv,
    );
    const client = handle.client;

    try {
      let blocks: ReturnType<typeof appendTurnConstraints> | undefined;

      const resumeAllowed =
        persistedParent &&
        persistedParent.profileKey === profileKey &&
        persistedParent.cwd === this.cwd &&
        client.supportsResume;

      if (resumeAllowed) {
        try {
          const resumed = await client.resumeSession({
            sessionId: persistedParent.agySessionId,
            cwd: this.cwd,
            mcpServers: [],
            appendSystemPrompt: persistedParent.initialSystemPrompt,
          });
          activeSid = resumed.sessionId || persistedParent.agySessionId;
          await this.ensureDefaultSessionMode(client, activeSid, resumed);
          resumedExisting = true;
          blocks = this.buildBranchBlocks(req, persistedParent.history, systemHash);
        } catch {
          // Persisted session missing/corrupt on disk -> fall through to fresh ephemeral session.
        }
      }

      if (!activeSid) {
        const created = await client.newSession({
          cwd: this.cwd,
          mcpServers: [],
          appendSystemPrompt: extractSystemPrompt(req.prompt),
        });
        activeSid = created.sessionId;
        await this.ensureDefaultSessionMode(client, activeSid, created);
        blocks = appendTurnConstraints(convertPromptSliceToAcp(req.prompt, 0), {
          toolChoice: req.toolChoice,
          responseFormat: req.responseFormat,
        });
      }

      handle.listeners.set(activeSid, (update) => {
        for (const part of converter.pushUpdate(update)) {
          req.emit(part);
        }
      });

      await client.setConfigOption(activeSid, "model", req.modelId);
      if (req.effort) {
        await client.setConfigOption(activeSid, "thought_level", req.effort).catch(() => undefined);
      }

      const res = await this.runCancellablePrompt(client, activeSid, blocks!, req.signal);
      for (const part of converter.finish(res.stopReason, false, res.usage)) {
        req.emit(part);
      }
      await this.deleteBinding(sourceSessionId);
    } finally {
      if (activeSid) {
        handle.listeners.delete(activeSid);
        await client.closeSession(activeSid).catch(() => undefined);
      }
      this.releaseClientHandle(handle);
      if (resumedExisting) {
        await this.deleteBinding(sourceSessionId);
      }
    }
  }

  /**
   * Handles `generate`, `title`, or standalone ephemeral requests:
   * - When `isBranch` and a live idle parent session exists with `supportsFork`, forks the parent
   *   session via `session/fork` to reuse full context without polluting the primary session.
   * - When `isBranch` and the parent is persisted (evicted/restarted), resumes and forks it in an
   *   ephemeral worker to avoid 24 KB transcript truncation.
   * - Otherwise runs an isolated ephemeral `agy acp` session and closes it immediately after.
   */
  private async runBranchOrEphemeral(req: RunTurnRequest, isBranch: boolean): Promise<void> {
    if (req.signal.aborted) {
      throw new Error("Request aborted");
    }

    const baseProfile = await this.resolveProfile();
    const effective = applyRuntimeOverrides(this.config, baseProfile, req.overrides);
    const profile = effective.profile;
    const effectiveConfig = effective.config;
    const profileKey = profileIdentityKey(profile, effectiveConfig);
    const systemHash = fingerprintSystemPrompt(req.prompt);

    const parent =
      isBranch && req.sourceSessionId ? this.live.get(this.key(req.sourceSessionId)) : undefined;

    const systemCompatible =
      req.kind === "compaction" ||
      systemHash === undefined ||
      parent?.history?.systemHash === systemHash;

    if (
      parent &&
      !parent.handle.client.isClosed &&
      parent.handle.client.supportsFork &&
      !parent.pendingTools.hasPending &&
      !parent.activePromptPromise &&
      parent.profileKey === profileKey &&
      systemCompatible
    ) {
      let forked: AcpSessionResult | undefined;
      parent.handle.refCount += 1;
      try {
        try {
          forked = await parent.handle.client.forkSession({
            sessionId: parent.agySessionId,
            cwd: this.cwd,
            mcpServers: [],
          });
        } catch {
          forked = undefined;
        }

        if (forked) {
          const forkedSid = forked.sessionId;
          await this.ensureDefaultSessionMode(parent.handle.client, forkedSid, forked);
          const converter = createStreamConverter({ initialUsedTokens: parent.lastUsedTokens });
          parent.handle.listeners.set(forkedSid, (update) => {
            for (const part of converter.pushUpdate(update)) {
              req.emit(part);
            }
          });

          try {
            await parent.handle.client.setConfigOption(forkedSid, "model", req.modelId);
            if (req.effort) {
              await parent.handle.client
                .setConfigOption(forkedSid, "thought_level", req.effort)
                .catch(() => undefined);
            }

            const blocks = this.buildBranchBlocks(req, parent.history, systemHash);
            const res = await this.runCancellablePrompt(parent.handle.client, forkedSid, blocks, req.signal);

            for (const part of converter.finish(res.stopReason, false, res.usage)) {
              req.emit(part);
            }
            return;
          } finally {
            parent.handle.listeners.delete(forkedSid);
            await parent.handle.client.closeSession(forkedSid).catch(() => undefined);
          }
        }
      } finally {
        this.releaseClientHandle(parent.handle);
      }
    }

    // Ephemeral / cold-fork turn on the shared profile process (tries cold resume+fork for persisted branch parents first)
    await ensureBridgeAgentFile(effectiveConfig.agentName, profile, {
      excludeDefaultComponents: effectiveConfig.excludeDefaultComponents,
    });
    const persistedParent =
      isBranch && req.sourceSessionId && this.bindingStore
        ? await this.bindingStore.get(this.profile.id, req.sourceSessionId)
        : undefined;

    const converter = createStreamConverter({ initialUsedTokens: persistedParent?.lastUsedTokens });
    let activeSid = "";
    const handle = await this.acquireClientHandle(
      effectiveConfig,
      profile,
      profileKey,
      effective.rpcTimeoutMs,
      effective.extraEnv,
    );
    const client = handle.client;

    try {
      let blocks: ReturnType<typeof appendTurnConstraints> | undefined;

      const coldForkAllowed =
        persistedParent &&
        persistedParent.profileKey === profileKey &&
        persistedParent.cwd === this.cwd &&
        client.supportsResume &&
        client.supportsFork &&
        (req.kind === "compaction" ||
          systemHash === undefined ||
          persistedParent.history.systemHash === systemHash);

      if (coldForkAllowed) {
        try {
          await client.resumeSession({
            sessionId: persistedParent.agySessionId,
            cwd: this.cwd,
            mcpServers: [],
          });
          try {
            const forked = await client.forkSession({
              sessionId: persistedParent.agySessionId,
              cwd: this.cwd,
              mcpServers: [],
            });
            await client.closeSession(persistedParent.agySessionId).catch(() => undefined);
            activeSid = forked.sessionId;
            await this.ensureDefaultSessionMode(client, activeSid, forked);
            blocks = this.buildBranchBlocks(req, persistedParent.history, systemHash);
          } catch {
            await client.closeSession(persistedParent.agySessionId).catch(() => undefined);
          }
        } catch {
          // Fall back to fresh ephemeral session below.
        }
      }

      if (!activeSid) {
        const created = await client.newSession({
          cwd: this.cwd,
          mcpServers: [],
          appendSystemPrompt: extractSystemPrompt(req.prompt),
        });
        activeSid = created.sessionId;
        await this.ensureDefaultSessionMode(client, activeSid, created);
        blocks = appendTurnConstraints(convertPromptSliceToAcp(req.prompt, 0), {
          toolChoice: req.toolChoice,
          responseFormat: req.responseFormat,
        });
      }

      handle.listeners.set(activeSid, (update) => {
        for (const part of converter.pushUpdate(update)) {
          req.emit(part);
        }
      });

      await client.setConfigOption(activeSid, "model", req.modelId);
      if (req.effort) {
        await client.setConfigOption(activeSid, "thought_level", req.effort).catch(() => undefined);
      }

      const res = await this.runCancellablePrompt(client, activeSid, blocks!, req.signal);
      for (const part of converter.finish(res.stopReason, false, res.usage)) {
        req.emit(part);
      }
    } finally {
      if (activeSid) {
        handle.listeners.delete(activeSid);
        await client.closeSession(activeSid).catch(() => undefined);
      }
      this.releaseClientHandle(handle);
    }
  }
}
