import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Content,
  LanguageModelV3FinishReason,
  LanguageModelV3FunctionTool,
  LanguageModelV3GenerateResult,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
  LanguageModelV3Usage,
} from "@ai-sdk/provider";
import type { SessionManager } from "../sessions.js";
import {
  FORK_SESSION_HEADER,
  parseRequestKind,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
} from "./request-kind.js";

export class AntigravityLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly supportedUrls = {};

  constructor(
    readonly provider: string,
    readonly modelId: string,
    private readonly sessions: SessionManager,
  ) {}

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options);
    const reader = stream.getReader();

    const content: LanguageModelV3Content[] = [];
    let currentText = "";
    let currentReasoning = "";
    let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: undefined };
    let usage: LanguageModelV3Usage = {
      inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 0, text: undefined, reasoning: undefined },
    };
    let warnings: LanguageModelV3GenerateResult["warnings"] = [];

    const flushText = () => {
      if (currentText.length > 0) {
        content.push({ type: "text", text: currentText });
        currentText = "";
      }
    };
    const flushReasoning = () => {
      if (currentReasoning.length > 0) {
        content.push({ type: "reasoning", text: currentReasoning });
        currentReasoning = "";
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.type === "stream-start") {
          warnings = value.warnings;
        } else if (value.type === "text-delta") {
          flushReasoning();
          currentText += value.delta;
        } else if (value.type === "text-end") {
          flushText();
        } else if (value.type === "reasoning-delta") {
          flushText();
          currentReasoning += value.delta;
        } else if (value.type === "reasoning-end") {
          flushReasoning();
        } else if (value.type === "tool-call") {
          flushReasoning();
          flushText();
          content.push(value);
        } else if (value.type === "error") {
          throw value.error instanceof Error ? value.error : new Error(String(value.error));
        } else if (value.type === "finish") {
          flushReasoning();
          flushText();
          finishReason = value.finishReason;
          usage = value.usage;
        }
      }
    } finally {
      reader.releaseLock();
    }

    return { content, finishReason, usage, warnings };
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const abort = new AbortController();
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal;

    const allFunctionTools = (options.tools ?? []).filter(
      (t): t is LanguageModelV3FunctionTool => t.type === "function",
    );
    const forcedToolName = options.toolChoice?.type === "tool" ? options.toolChoice.toolName : undefined;
    const tools =
      options.toolChoice?.type === "none"
        ? []
        : forcedToolName
          ? allFunctionTools.filter((t) => t.name === forcedToolName)
          : allFunctionTools;

    const headers = options.headers ?? {};
    const kind = parseRequestKind(headers[REQUEST_KIND_HEADER]);
    const sessionHeader = headers[SESSION_ID_HEADER];
    const forkHeader = headers[FORK_SESSION_HEADER];

    const providerOpts = options.providerOptions?.[this.provider] as Record<string, unknown> | undefined;
    const effort = typeof providerOpts?.effort === "string" ? providerOpts.effort : undefined;

    const isPrimary = kind === "primary";
    const isBranch = kind === "compaction" || kind === "generate";

    let cancelled = false;
    let task: Promise<void> | undefined;

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });
        task = this.sessions
          .runTurn({
            opencodeSessionId: isPrimary ? sessionHeader : undefined,
            sourceSessionId: isPrimary ? forkHeader : isBranch ? sessionHeader : undefined,
            kind,
            modelId: this.modelId,
            effort,
            prompt: options.prompt,
            tools: isPrimary ? tools : [],
            toolChoice: options.toolChoice,
            responseFormat: options.responseFormat,
            signal,
            emit: (part) => {
              if (!cancelled) controller.enqueue(part);
            },
          })
          .then(
            () => {
              if (!cancelled) controller.close();
            },
            (err) => {
              if (!cancelled) controller.error(err);
            },
          );
      },
      cancel: async () => {
        cancelled = true;
        abort.abort();
        await task?.catch(() => undefined);
      },
    });

    return { stream };
  }
}
