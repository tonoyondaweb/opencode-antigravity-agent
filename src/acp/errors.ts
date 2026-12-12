import { APICallError } from "@ai-sdk/provider";

export type ClassifiedErrorKind =
  | "aborted"
  | "missing_binary"
  | "auth"
  | "rate_limit"
  | "quota"
  | "timeout"
  | "bad_request"
  | "transient"
  | "unknown";

export interface ClassifiedAgyError {
  readonly kind: ClassifiedErrorKind;
  readonly message: string;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly isRetryable: boolean;
  readonly rpcCode?: number;
  readonly data?: unknown;
}

const ABORT_RE = /\b(aborted|abort|cancelled|canceled)\b/i;
const AUTH_401_RE =
  /\b(not logged in|not authenticated|unauthenticated|unauthorized|authentication required|auth required|authentication failed|invalid api key|api[_\s-]?key[_\s-]?invalid|expired token|re-?authenticate|login required|sign in required|401)\b/i;
const AUTH_403_RE = /\b(forbidden|permission[_\s-]?denied|access denied|403)\b/i;
const QUOTA_RE = /\b(quota exceeded|insufficient quota|out of quota|resource[_\s-]?exhausted|usage limit|credit balance)\b/i;
const RATE_LIMIT_RE = /\b(rate[_\s-]?limit|too many requests|429|throttl)/i;
const TIMEOUT_RE = /\b(timed out|timeout|etimedout|deadline[_\s-]?exceeded|408|504)\b/i;
const BAD_REQUEST_RE = /\b(invalid[_\s-]?argument|invalid params|bad request|model not found|unsupported model|400|404)\b/i;
const TRANSIENT_RE =
  /\b(unavailable|overloaded|internal error|service unavailable|bad gateway|econnreset|econnrefused|epipe|500|502|503|exited \(code=)/i;

/**
 * Extracts a retry delay in milliseconds from structured error metadata or natural-language
 * messages (e.g. "retry after 45s", "retry in 1m 20s", "reset in 2h 5m", "retryAfterMs: 30000").
 */
export function parseRetryAfterMs(message: string, data?: unknown): number | undefined {
  if (data && typeof data === "object") {
    const rec = data as Record<string, unknown>;
    if (typeof rec.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs > 0) {
      return Math.round(rec.retryAfterMs);
    }
    if (typeof rec.retryAfter === "number" && Number.isFinite(rec.retryAfter) && rec.retryAfter > 0) {
      return Math.round(rec.retryAfter * 1000);
    }
    if (typeof rec.retryDelay === "string") {
      const parsed = parseDurationStringMs(rec.retryDelay);
      if (parsed !== undefined) return parsed;
    }
  }

  const compound = message.match(
    /(?:retry(?:\s+again)?\s+(?:after|in)|reset(?:s)?\s+in|wait)\s+(?:(\d+)\s*h(?:ours?|rs?)?\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?)?/i,
  );
  if (compound && (compound[1] || compound[2] || compound[3])) {
    const hours = compound[1] ? Number(compound[1]) : 0;
    const mins = compound[2] ? Number(compound[2]) : 0;
    const secs = compound[3] ? Number(compound[3]) : 0;
    const totalMs = Math.round((hours * 3600 + mins * 60 + secs) * 1000);
    if (totalMs > 0) return totalMs;
  }

  const msMatch = message.match(/(?:retry(?:\s+again)?\s+(?:after|in)|wait)\s+(\d+)\s*ms\b/i);
  if (msMatch) {
    const ms = Number(msMatch[1]);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }

  return undefined;
}

function parseDurationStringMs(input: string): number | undefined {
  const trimmed = input.trim();
  const secOnly = trimmed.match(/^(\d+(?:\.\d+)?)s$/i);
  if (secOnly) {
    const ms = Math.round(Number(secOnly[1]) * 1000);
    return ms > 0 ? ms : undefined;
  }
  const msOnly = trimmed.match(/^(\d+)ms$/i);
  if (msOnly) {
    const ms = Number(msOnly[1]);
    return ms > 0 ? ms : undefined;
  }
  return undefined;
}

function extractExplicitStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as Record<string, unknown>;
  for (const key of ["statusCode", "status"] as const) {
    const val = rec[key];
    if (typeof val === "number" && val >= 400 && val <= 599) return val;
  }
  if (rec.data && typeof rec.data === "object") {
    const d = rec.data as Record<string, unknown>;
    for (const key of ["statusCode", "status", "httpStatus"] as const) {
      const val = d[key];
      if (typeof val === "number" && val >= 400 && val <= 599) return val;
    }
  }
  return undefined;
}

function extractErrnoCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const rec = err as Record<string, unknown>;
  if (typeof rec.code === "string") return rec.code;
  if (rec.cause && typeof rec.cause === "object") {
    const causeCode = (rec.cause as Record<string, unknown>).code;
    if (typeof causeCode === "string") return causeCode;
  }
  return undefined;
}

export function classifyAgyError(err: unknown): ClassifiedAgyError {
  if (APICallError.isInstance(err)) {
    const statusCode = err.statusCode;
    const retryHeader = err.responseHeaders?.["retry-after"];
    const headerMs =
      retryHeader && !Number.isNaN(Number(retryHeader)) ? Math.round(Number(retryHeader) * 1000) : undefined;
    const retryAfterMs = headerMs ?? parseRetryAfterMs(err.message, err.data);
    const kind: ClassifiedErrorKind =
      statusCode === 401 || statusCode === 403
        ? "auth"
        : statusCode === 429
          ? QUOTA_RE.test(err.message)
            ? "quota"
            : "rate_limit"
          : statusCode === 408 || statusCode === 504
            ? "timeout"
            : statusCode !== undefined && statusCode >= 500
              ? "transient"
              : statusCode !== undefined && statusCode >= 400
                ? "bad_request"
                : "unknown";
    return {
      kind,
      message: err.message,
      statusCode,
      retryAfterMs,
      isRetryable: err.isRetryable,
      data: err.data,
    };
  }

  const message = err instanceof Error ? err.message : String(err ?? "Unknown Antigravity error");
  const rec = err && typeof err === "object" ? (err as Record<string, unknown>) : undefined;
  const rpcCode = typeof rec?.code === "number" ? rec.code : undefined;
  const data = rec?.data;
  const errno = extractErrnoCode(err);
  const explicitStatus = extractExplicitStatusCode(err);

  if ((err instanceof Error && err.name === "AbortError") || ABORT_RE.test(message)) {
    return { kind: "aborted", message, isRetryable: false, rpcCode, data };
  }

  if (errno === "ENOENT" || /\bENOENT\b/.test(message)) {
    return {
      kind: "missing_binary",
      message,
      statusCode: 503,
      isRetryable: false,
      rpcCode,
      data,
    };
  }

  const retryAfterMs = parseRetryAfterMs(message, data);

  if (explicitStatus === 401 || AUTH_401_RE.test(message)) {
    return {
      kind: "auth",
      message,
      statusCode: 401,
      isRetryable: false,
      rpcCode,
      data,
    };
  }

  if (explicitStatus === 403 || AUTH_403_RE.test(message)) {
    return {
      kind: "auth",
      message,
      statusCode: 403,
      isRetryable: false,
      rpcCode,
      data,
    };
  }

  if (explicitStatus === 429 || QUOTA_RE.test(message) || RATE_LIMIT_RE.test(message)) {
    return {
      kind: QUOTA_RE.test(message) ? "quota" : "rate_limit",
      message,
      statusCode: 429,
      retryAfterMs,
      isRetryable: false,
      rpcCode,
      data,
    };
  }

  if (explicitStatus === 408 || explicitStatus === 504 || TIMEOUT_RE.test(message)) {
    return {
      kind: "timeout",
      message,
      statusCode: explicitStatus ?? 408,
      retryAfterMs,
      isRetryable: true,
      rpcCode,
      data,
    };
  }

  if (rpcCode === -32602 || explicitStatus === 400 || explicitStatus === 404 || BAD_REQUEST_RE.test(message)) {
    return {
      kind: "bad_request",
      message,
      statusCode: explicitStatus ?? (/\b404\b|not found/i.test(message) ? 404 : 400),
      isRetryable: false,
      rpcCode,
      data,
    };
  }

  if ((explicitStatus !== undefined && explicitStatus >= 500) || TRANSIENT_RE.test(message)) {
    return {
      kind: "transient",
      message,
      statusCode: explicitStatus ?? 503,
      retryAfterMs,
      isRetryable: true,
      rpcCode,
      data,
    };
  }

  return {
    kind: "unknown",
    message,
    statusCode: explicitStatus,
    retryAfterMs,
    isRetryable: true,
    rpcCode,
    data,
  };
}

/**
 * Converts an Antigravity ACP/subprocess error into an AI SDK `APICallError` with structured
 * HTTP status code and `Retry-After` header so OpenCode's error normalizer surfaces clean
 * rate-limit countdowns, auth prompts, and retry policies across Server, TUI, and Desktop.
 * User-initiated aborts are returned unchanged.
 */
export function toAntigravityApiError(
  err: unknown,
  context?: { readonly modelId?: string; readonly providerId?: string },
): Error {
  if (APICallError.isInstance(err)) return err;

  const classified = classifyAgyError(err);
  if (classified.kind === "aborted") {
    return err instanceof Error ? err : new Error(classified.message);
  }

  const responseHeaders: Record<string, string> = {};
  if (classified.retryAfterMs !== undefined && classified.retryAfterMs > 0) {
    responseHeaders["retry-after"] = String(Math.max(1, Math.ceil(classified.retryAfterMs / 1000)));
  }

  const url = context?.modelId
    ? `acp://antigravity/${encodeURIComponent(context.modelId)}`
    : "acp://antigravity";

  return new APICallError({
    message: classified.message,
    url,
    requestBodyValues: undefined,
    statusCode: classified.statusCode,
    responseHeaders: Object.keys(responseHeaders).length > 0 ? responseHeaders : undefined,
    responseBody:
      classified.data !== undefined
        ? typeof classified.data === "string"
          ? classified.data
          : JSON.stringify(classified.data)
        : undefined,
    isRetryable: classified.isRetryable,
    cause: err,
    data: {
      kind: classified.kind,
      ...(classified.rpcCode !== undefined ? { rpcCode: classified.rpcCode } : {}),
      ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
      ...(context?.providerId ? { providerId: context.providerId } : {}),
    },
  });
}
