import crypto from "node:crypto";
import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3Content,
  type LanguageModelV3FinishReason,
  type LanguageModelV3FunctionTool,
  type LanguageModelV3GenerateResult,
  type LanguageModelV3StreamPart,
  type LanguageModelV3StreamResult,
  type LanguageModelV3Usage,
} from "@ai-sdk/provider";
import { toAntigravityApiError } from "../acp/errors.js";
import type { ProviderRuntimeOverrides, TitleModelConfig } from "../config.js";
import type { SessionManager } from "../sessions.js";
import {
  FORK_SESSION_HEADER,
  parseRequestKind,
  REQUEST_KIND_HEADER,
  SESSION_ID_HEADER,
} from "./request-kind.js";

export interface AntigravityLanguageModelOptions {
  /** Optional Antigravity model override used for `kind === "title"` requests. */
  readonly titleModel?: TitleModelConfig;
  /** Optional lookup for routing `titleModel` to another Antigravity profile's `SessionManager`. */
  readonly resolveSessionManager?: (providerID: string) => SessionManager | undefined;
}

export class AntigravityLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly supportedUrls = {};
  private readonly titleModel?: TitleModelConfig;
  private readonly resolveSessionManager?: (providerID: string) => SessionManager | undefined;

  constructor(
    readonly provider: string,
    readonly modelId: string,
    private readonly sessions: SessionManager,
    private readonly overrides?: ProviderRuntimeOverrides,
    private readonly allowCacheWarming = false,
    extra?: AntigravityLanguageModelOptions,
  ) {
    this.titleModel = extra?.titleModel;
    this.resolveSessionManager = extra?.resolveSessionManager;
  }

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
    let response: LanguageModelV3GenerateResult["response"];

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
        } else if (value.type === "response-metadata") {
          response = {
            ...(value.id !== undefined ? { id: value.id } : {}),
            ...(value.timestamp !== undefined ? { timestamp: value.timestamp } : {}),
            ...(value.modelId !== undefined ? { modelId: value.modelId } : {}),
          };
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

    return { content, finishReason, usage, warnings, ...(response ? { response } : {}) };
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    const headers = options.headers ?? {};
    const kind = parseRequestKind(headers[REQUEST_KIND_HEADER]);
    const warmingHeader = headers["x-opencode-warming"] ?? headers["X-Opencode-Warming"];
    if (
      !this.allowCacheWarming &&
      (kind === "warming" || warmingHeader === "true" || warmingHeader === "1")
    ) {
      throw new APICallError({
        message:
          "Cache warming is enforced disabled for Antigravity profiles (set allowCacheWarming: true in plugin options to opt in).",
        url: `antigravity-acp://${this.provider}/${this.modelId}`,
        requestBodyValues: { modelId: this.modelId, kind },
        statusCode: 400,
        isRetryable: false,
        data: { type: "warming_disabled", providerID: this.provider, modelID: this.modelId },
      });
    }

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

    const sessionHeader = headers[SESSION_ID_HEADER];
    const forkHeader = headers[FORK_SESSION_HEADER];

    const providerOpts = options.providerOptions?.[this.provider] as Record<string, unknown> | undefined;
    const effort = typeof providerOpts?.effort === "string" ? providerOpts.effort : undefined;

    const isPrimary = kind === "primary";
    const isBranch = kind === "compaction" || kind === "generate";

    const titleTarget =
      kind === "title" && this.titleModel
        ? {
            sessions:
              this.titleModel.providerID === this.provider
                ? this.sessions
                : this.resolveSessionManager?.(this.titleModel.providerID),
            modelId: this.titleModel.id,
            effort: this.titleModel.effort,
            overrides: this.titleModel.providerID === this.provider ? this.overrides : undefined,
          }
        : undefined;

    const useTitleOverride =
      Boolean(titleTarget?.sessions) &&
      (titleTarget!.sessions !== this.sessions ||
        titleTarget!.modelId !== this.modelId ||
        titleTarget!.effort !== effort);

    let cancelled = false;
    let metadataEmitted = false;
    let task: Promise<void> | undefined;
    const responseId = `agy_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] });

        const runAttempt = (target: {
          sessions: SessionManager;
          modelId: string;
          effort: string | undefined;
          overrides: ProviderRuntimeOverrides | undefined;
        }) => {
          let emittedInAttempt = false;
          return target.sessions
            .runTurn({
              opencodeSessionId: isPrimary ? sessionHeader : undefined,
              sourceSessionId: isPrimary ? forkHeader : isBranch ? sessionHeader : undefined,
              kind,
              modelId: target.modelId,
              effort: target.effort,
              prompt: options.prompt,
              tools: isPrimary ? tools : [],
              toolChoice: options.toolChoice,
              responseFormat: options.responseFormat,
              signal,
              overrides: target.overrides,
              emit: (part) => {
                if (cancelled) return;
                emittedInAttempt = true;
                if (!metadataEmitted && part.type !== "stream-start") {
                  metadataEmitted = true;
                  controller.enqueue({
                    type: "response-metadata",
                    id: responseId,
                    timestamp: new Date(),
                    modelId: target.modelId,
                  });
                }
                controller.enqueue(part);
              },
            })
            .then(
              () => ({ ok: true as const }),
              (err: unknown) => ({ ok: false as const, err, emittedInAttempt }),
            );
        };

        task = (async () => {
          if (useTitleOverride && titleTarget?.sessions) {
            const first = await runAttempt({
              sessions: titleTarget.sessions,
              modelId: titleTarget.modelId,
              effort: titleTarget.effort,
              overrides: titleTarget.overrides,
            });
            if (first.ok) return;
            if (cancelled || signal.aborted || first.emittedInAttempt) {
              throw first.err;
            }
            // Configured Antigravity titleModel failed before emitting output: fall back
            // seamlessly to the session's active Antigravity model so titles still succeed.
          }

          const res = await runAttempt({
            sessions: this.sessions,
            modelId: this.modelId,
            effort,
            overrides: this.overrides,
          });
          if (!res.ok) throw res.err;
        })().then(
          () => {
            if (!cancelled) controller.close();
          },
          (err) => {
            if (!cancelled) {
              controller.error(
                toAntigravityApiError(err, { modelId: this.modelId, providerId: this.provider }),
              );
            }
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
