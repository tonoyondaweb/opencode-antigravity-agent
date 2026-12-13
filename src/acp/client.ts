import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import readline from "node:readline";
import type { PluginConfig, ProfileConfig } from "../config.js";
import type {
  AcpHttpMcpServer,
  AcpInitializeResult,
  AcpPromptBlock,
  AcpPromptResult,
  AcpSessionResult,
  AcpSessionUpdate,
  JsonRpcNotification,
  JsonRpcResponse,
} from "./types.js";

interface AgyAcpClientOptions {
  readonly config: PluginConfig;
  readonly profile: ProfileConfig;
  readonly cwd: string;
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void;
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null) => void;
  /** Timeout in ms for control RPCs like `initialize`, `session/new`, `session/fork`. Defaults to 30s. */
  readonly rpcTimeoutMs?: number;
  /** Optional extra environment variables merged into the spawned `agy acp` process. */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_CONTROL_RPC_TIMEOUT_MS = 30_000;
const MAX_STDERR_TAIL_CHARS = 4_096;

export class AgyAcpClient {
  private readonly proc: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly defaultRpcTimeoutMs: number;
  private nextId = 1;
  private closed = false;
  private stderrTail = "";
  private initResult?: AcpInitializeResult;

  private constructor(
    proc: ChildProcessWithoutNullStreams,
    defaultRpcTimeoutMs: number,
    private readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void,
    onExit?: (code: number | null, signal: NodeJS.Signals | null) => void,
  ) {
    this.proc = proc;
    this.defaultRpcTimeoutMs = defaultRpcTimeoutMs;

    // Guard against async EPIPE when the child exits mid-write.
    proc.stdin.on("error", () => {
      // Handled via proc error/exit listeners.
    });

    // Continuously drain stderr so the OS pipe buffer never fills and deadlocks `agy acp`.
    proc.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail += chunk.toString("utf8");
      if (this.stderrTail.length > MAX_STDERR_TAIL_CHARS) {
        this.stderrTail = this.stderrTail.slice(-MAX_STDERR_TAIL_CHARS);
      }
    });

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      // Server -> client JSON-RPC requests must be checked BEFORE this.pending because
      // client and server IDs are independent namespaces in JSON-RPC 2.0 (both may start at 1).
      // Client capabilities are {}, so reply with standard -32601 Method not found.
      if (
        typeof parsed.method === "string" &&
        (typeof parsed.id === "number" || typeof parsed.id === "string")
      ) {
        try {
          this.sendRaw({
            jsonrpc: "2.0",
            id: parsed.id,
            error: { code: -32601, message: `Unsupported client RPC method: ${parsed.method}` },
          });
        } catch {
          // Process already closed while draining buffered stdout.
        }
        return;
      }

      if (typeof parsed.id === "number" && this.pending.has(parsed.id)) {
        const res = parsed as unknown as JsonRpcResponse;
        const entry = this.pending.get(res.id)!;
        this.pending.delete(res.id);
        if (entry.timer) clearTimeout(entry.timer);
        if (res.error) {
          const err = new Error(`ACP error ${res.error.code}: ${res.error.message}`);
          (err as Error & { code?: number; data?: unknown }).code = res.error.code;
          (err as Error & { code?: number; data?: unknown }).data = res.error.data;
          entry.reject(err);
        } else {
          entry.resolve(res.result);
        }
        return;
      }

      const notif = parsed as unknown as JsonRpcNotification;
      if (notif.method === "session/update" && notif.params && typeof notif.params === "object") {
        const params = notif.params as { sessionId?: string; update?: AcpSessionUpdate };
        if (params.sessionId && params.update) {
          this.onUpdate?.(params.sessionId, params.update);
        }
      }
    });

    proc.on("error", (err) => {
      this.closed = true;
      const wrapped = new Error(`Failed to spawn/communicate with agy acp: ${err.message}`, { cause: err });
      const errno = (err as NodeJS.ErrnoException).code;
      if (errno) {
        (wrapped as NodeJS.ErrnoException).code = errno;
      }
      this.rejectAllPending(wrapped);
    });

    proc.on("exit", (code, signal) => {
      this.closed = true;
      const tail = this.stderrTail.trim();
      const suffix = tail ? ` (stderr: ${tail.slice(-300)})` : "";
      const err = new Error(`agy acp exited (code=${code}, signal=${signal})${suffix}`);
      this.rejectAllPending(err);
      onExit?.(code, signal);
    });
  }

  private rejectAllPending(err: Error): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  static async start(options: AgyAcpClientOptions): Promise<AgyAcpClient> {
    const args: string[] = [
      "acp",
      ...(options.config.processPerSession ? ["--process-per-session"] : []),
      "--include-default-customizations=false",
      "--dangerously-skip-permissions",
      "--agent",
      options.config.agentName,
    ];

    if (options.config.disableTelemetry) args.push("--disable-telemetry");
    if (options.profile.geminiDir) args.push("--gemini-dir", options.profile.geminiDir);
    if (options.profile.appDataDir) args.push("--app-data-dir", options.profile.appDataDir);

    const env: NodeJS.ProcessEnv = { ...process.env, ...(options.extraEnv ?? {}) };
    if (options.profile.authMode === "oauth-personal") {
      delete env.GEMINI_API_KEY;
      delete env.GOOGLE_CLOUD_PROJECT;
      delete env.GOOGLE_CLOUD_LOCATION;
    }
    if (options.profile.authMode === "gemini-api-key" && options.profile.geminiApiKey) {
      env.GEMINI_API_KEY = options.profile.geminiApiKey;
    }
    if (options.profile.authMode === "agent-platform") {
      if (options.profile.gcpProject) env.GOOGLE_CLOUD_PROJECT = options.profile.gcpProject;
      if (options.profile.gcpLocation) env.GOOGLE_CLOUD_LOCATION = options.profile.gcpLocation;
    }

    const proc = spawn(options.config.agyPath, args, {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_CONTROL_RPC_TIMEOUT_MS;
    const client = new AgyAcpClient(proc, rpcTimeoutMs, options.onUpdate, options.onExit);
    try {
      client.initResult = await client.call<AcpInitializeResult>(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "opencode-antigravity-agent", version: "0.1.0" },
        },
        rpcTimeoutMs,
      );
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  get capabilities(): AcpInitializeResult["agentCapabilities"] {
    return this.initResult?.agentCapabilities;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get supportsFork(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.fork);
  }

  get supportsResume(): boolean {
    return Boolean(this.initResult?.agentCapabilities?.sessionCapabilities?.resume);
  }

  private sendRaw(message: unknown): void {
    if (this.closed) throw new Error("agy acp process is closed");
    this.proc.stdin.write(`${JSON.stringify(message)}\n`);
  }

  call<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`Cannot call ${method}: agy acp process is closed`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const effectiveTimeout = timeoutMs ?? (method === "session/prompt" ? 0 : this.defaultRpcTimeoutMs);
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          reject(new Error(`ACP RPC '${method}' timed out after ${effectiveTimeout}ms`));
        }, effectiveTimeout);
      }
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  newSession(params: {
    readonly cwd: string;
    readonly mcpServers: readonly AcpHttpMcpServer[];
    readonly appendSystemPrompt?: string;
  }): Promise<AcpSessionResult> {
    const _meta = params.appendSystemPrompt
      ? { antigravity: { systemPrompt: { append: params.appendSystemPrompt } } }
      : undefined;
    return this.call<AcpSessionResult>("session/new", {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(_meta ? { _meta } : {}),
    });
  }

  forkSession(params: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly mcpServers: readonly AcpHttpMcpServer[];
    readonly forkMessageId?: string;
  }): Promise<AcpSessionResult> {
    const _meta = params.forkMessageId
      ? { jetbrains: { air: { fork: { messageId: params.forkMessageId } } } }
      : undefined;
    return this.call<AcpSessionResult>("session/fork", {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(_meta ? { _meta } : {}),
    });
  }

  resumeSession(params: {
    readonly sessionId: string;
    readonly cwd: string;
    readonly mcpServers: readonly AcpHttpMcpServer[];
    readonly appendSystemPrompt?: string;
  }): Promise<AcpSessionResult> {
    const _meta = params.appendSystemPrompt
      ? { antigravity: { systemPrompt: { append: params.appendSystemPrompt } } }
      : undefined;
    return this.call<AcpSessionResult>("session/resume", {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(_meta ? { _meta } : {}),
    });
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    return this.call("session/set_config_option", { sessionId, configId, value });
  }

  setMode(sessionId: string, modeId: string): Promise<unknown> {
    return this.call("session/set_mode", { sessionId, modeId });
  }

  prompt(sessionId: string, prompt: readonly AcpPromptBlock[]): Promise<AcpPromptResult> {
    return this.call<AcpPromptResult>("session/prompt", { sessionId, prompt }, 0);
  }

  cancel(sessionId: string): void {
    if (this.closed) return;
    try {
      this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } });
    } catch {
      // Ignore write failure on closing pipe
    }
  }

  closeSession(sessionId: string): Promise<unknown> {
    return this.call("session/close", { sessionId }, 5_000).catch(() => undefined);
  }

  logout(): Promise<unknown> {
    return this.call("auth/logout", {}, 10_000).catch(() => undefined);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error("agy acp client closed"));
    try {
      this.proc.stdin.end();
    } catch {
      // Ignore if stdin is already closed.
    }
    killChildProcess(this.proc, 2_000);
  }
}

/** Sends SIGTERM to a child process and escalates to SIGKILL after `killTimeoutMs` if still alive. */
export function killChildProcess(proc: ChildProcess, killTimeoutMs = 2_000): void {
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const killTimer = setTimeout(() => {
    if (proc.exitCode === null && !proc.killed) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }, killTimeoutMs);
  killTimer.unref();
}
