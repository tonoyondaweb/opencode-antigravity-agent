import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpToolCallResult, McpToolContent } from "./pending.js";

/**
 * Default total UTF-8 byte cap across all text content blocks in a single MCP tool response.
 * Kept safely below `agy acp`'s empirically verified ~10 KB (10,000–10,240 B) silent offload cutoff.
 */
export const DEFAULT_MAX_OUTPUT_CHARS = 9_600;
export const OUTPUT_DIR = path.join(os.tmpdir(), "opencode", "antigravity-output");

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const LEADING_HEADER_RE = /^(?:[A-Za-z][A-Za-z0-9 _-]{0,30}:[^\n]{0,120}\n){1,3}/;
const MAX_SECTIONED_OBJECT_KEYS = 20;
const MAX_WATERFILL_ARRAY_ITEMS = 12;

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Slices a UTF-8 byte-bounded prefix without splitting surrogate pairs or multibyte code points.
 * When `snapToNewline` is true, prefers ending on a newline within the last 25% of the slice.
 */
export function sliceUtf8Prefix(text: string, maxBytes: number, snapToNewline = false): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;

  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const end = mid < text.length && isLowSurrogate(text.charCodeAt(mid)) ? mid - 1 : mid;
    if (utf8Bytes(text.slice(0, end)) <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  let end = lo;
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) {
    end = Math.max(0, end - 1);
  }
  while (end > 0 && utf8Bytes(text.slice(0, end)) > maxBytes) {
    end--;
    if (end > 0 && isLowSurrogate(text.charCodeAt(end))) end--;
  }

  if (snapToNewline && end > 0) {
    const nl = text.lastIndexOf("\n", end - 1);
    if (nl >= Math.floor(end * 0.75)) {
      end = nl;
    }
  }

  return text.slice(0, end);
}

/**
 * Slices a UTF-8 byte-bounded suffix without splitting surrogate pairs or multibyte code points.
 * When `snapToNewline` is true, prefers starting right after a newline within the first 25% of the slice.
 */
export function sliceUtf8Suffix(text: string, maxBytes: number, snapToNewline = false): string {
  if (maxBytes <= 0 || text.length === 0) return "";
  if (utf8Bytes(text) <= maxBytes) return text;

  let lo = Math.max(0, text.length - maxBytes);
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const start = mid > 0 && isLowSurrogate(text.charCodeAt(mid)) ? mid + 1 : mid;
    if (utf8Bytes(text.slice(start)) <= maxBytes) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }

  let start = lo;
  if (start < text.length && isLowSurrogate(text.charCodeAt(start))) {
    start = Math.min(text.length, start + 1);
  }
  while (start < text.length && utf8Bytes(text.slice(start)) > maxBytes) {
    start++;
    if (start < text.length && isLowSurrogate(text.charCodeAt(start))) start++;
  }

  if (snapToNewline && start < text.length) {
    const sub = text.slice(start);
    const nl = sub.indexOf("\n");
    if (nl >= 0 && nl <= Math.floor(sub.length * 0.25)) {
      start += nl + 1;
    }
  }

  return text.slice(start);
}

/**
 * Safe lossless cleanup that NEVER strips leading code indentation:
 * - Removes ANSI escape sequences
 * - Normalizes CRLF / CR line endings to LF
 * - Collapses >= 4 consecutive identical non-empty lines into one line + repeat count
 * - Collapses >= 4 consecutive blank lines into 2 blank lines
 */
export function losslessCleanup(text: string): string {
  const normalized = text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n?/g, "\n");
  if (!normalized.includes("\n")) return normalized;

  const lines = normalized.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    let j = i + 1;
    while (j < lines.length && lines[j] === line) {
      j++;
    }
    const run = j - i;
    if (run >= 4) {
      if (line === "") {
        out.push("", "");
      } else {
        out.push(line, `[previous line repeated ${run - 1} times]`);
      }
    } else {
      for (let k = i; k < j; k++) {
        out.push(lines[k]!);
      }
    }
    i = j;
  }
  return out.join("\n");
}

/**
 * Progressive water-filling fair-share allocator:
 * Items smaller than or equal to the current fair share keep 100% of their size,
 * and their unused share flows into the budget for oversized items.
 */
export function waterFillBudgets(sizes: readonly number[], totalBudget: number): number[] {
  const n = sizes.length;
  if (n === 0) return [];
  const budgets = new Array<number>(n).fill(0);
  const clampedTotal = Math.max(0, Math.floor(totalBudget));
  if (clampedTotal === 0) return budgets;

  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => sizes[a]! - sizes[b]!);
  let remaining = clampedTotal;
  let left = n;

  for (let pos = 0; pos < n; pos++) {
    const idx = order[pos]!;
    const share = Math.floor(remaining / left);
    if (sizes[idx]! <= share) {
      budgets[idx] = sizes[idx]!;
      remaining -= sizes[idx]!;
      left--;
    } else {
      const base = Math.floor(remaining / left);
      let extra = remaining % left;
      for (let k = pos; k < n; k++) {
        const remIdx = order[k]!;
        budgets[remIdx] = base + (extra > 0 ? 1 : 0);
        if (extra > 0) extra--;
      }
      break;
    }
  }

  return budgets;
}

/**
 * Slices text into head + tail within `maxBytes`, snapping to line boundaries when possible
 * and falling back cleanly to UTF-8-safe character slicing for single giant lines.
 */
export function headTailSlice(text: string, maxBytes: number, headRatio = 0.55): string {
  const totalBytes = utf8Bytes(text);
  if (totalBytes <= maxBytes) return text;
  if (maxBytes <= 0) return "";
  if (maxBytes < 96) return sliceUtf8Prefix(text, maxBytes, false);

  // Reserve room for the omission marker (conservative upper bound for digit lengths).
  const sampleMarker = `\n\n[... omitted ${totalBytes} bytes ...]\n\n`;
  const markerReserve = utf8Bytes(sampleMarker) + 16;
  const avail = Math.max(0, maxBytes - markerReserve);
  if (avail < 32) return sliceUtf8Prefix(text, maxBytes, false);

  const clampedRatio = Math.min(0.8, Math.max(0.2, headRatio));
  const headBudget = Math.floor(avail * clampedRatio);
  const tailBudget = avail - headBudget;

  const head = sliceUtf8Prefix(text, headBudget, true);
  const tail = sliceUtf8Suffix(text, tailBudget, true);
  const omittedBytes = Math.max(0, totalBytes - utf8Bytes(head) - utf8Bytes(tail));
  const omittedChars = Math.max(0, text.length - head.length - tail.length);
  const marker = `\n\n[... omitted ${omittedChars} chars (${omittedBytes} B) ...]\n\n`;

  let assembled = `${head}${marker}${tail}`;
  if (utf8Bytes(assembled) > maxBytes) {
    const trimTail = sliceUtf8Suffix(tail, Math.max(0, maxBytes - utf8Bytes(head) - utf8Bytes(marker)), false);
    assembled = `${head}${marker}${trimTail}`;
  }
  if (utf8Bytes(assembled) > maxBytes) {
    assembled = sliceUtf8Prefix(assembled, maxBytes, false);
  }
  return assembled;
}

function splitLeadingHeaders(text: string): { prefix: string; jsonText: string } | undefined {
  const trimmedStart = text.trimStart();
  if (trimmedStart.startsWith("{") || trimmedStart.startsWith("[")) {
    return { prefix: "", jsonText: trimmedStart.trimEnd() };
  }
  const match = text.match(LEADING_HEADER_RE);
  if (!match) return undefined;
  const prefix = match[0];
  const rest = text.slice(prefix.length).trim();
  if (rest.startsWith("{") || rest.startsWith("[")) {
    return { prefix, jsonText: rest };
  }
  return undefined;
}

function formatJsonValueForSection(value: unknown): string {
  if (typeof value === "string") return losslessCleanup(value);
  if (value === null || value === undefined || typeof value !== "object") return String(value);
  return losslessCleanup(JSON.stringify(value));
}

function formatJsonObjectSectioned(
  obj: Record<string, unknown>,
  budgetBytes: number,
  headRatio: number,
): { text: string; truncated: boolean } | undefined {
  const entries = Object.entries(obj);
  if (entries.length === 0 || entries.length > MAX_SECTIONED_OBJECT_KEYS) return undefined;

  const headers = entries.map(([key], idx) => `${idx === 0 ? "" : "\n\n"}=== ${key} ===\n`);
  const values = entries.map(([, val]) => formatJsonValueForSection(val));
  const headerBytes = headers.reduce((sum, h) => sum + utf8Bytes(h), 0);
  if (headerBytes >= Math.floor(budgetBytes * 0.6)) return undefined;

  const valueSizes = values.map((v) => utf8Bytes(v));
  const totalUnescaped = headerBytes + valueSizes.reduce((sum, n) => sum + n, 0);

  if (totalUnescaped <= budgetBytes) {
    const text = entries.map((_, i) => `${headers[i]}${values[i]}`).join("");
    return { text, truncated: false };
  }

  const valueBudget = Math.max(0, budgetBytes - headerBytes);
  const perFieldBudgets = waterFillBudgets(valueSizes, valueBudget);
  let truncated = false;
  const parts: string[] = [];

  for (let i = 0; i < entries.length; i++) {
    const val = values[i]!;
    const alloc = perFieldBudgets[i]!;
    if (valueSizes[i]! <= alloc) {
      parts.push(`${headers[i]}${val}`);
    } else {
      truncated = true;
      parts.push(`${headers[i]}${headTailSlice(val, alloc, headRatio)}`);
    }
  }

  return { text: parts.join(""), truncated };
}

function formatJsonArray(
  arr: readonly unknown[],
  budgetBytes: number,
  headRatio: number,
): { text: string; truncated: boolean } | undefined {
  if (arr.length === 0) return undefined;
  const items = arr.map((el) => (typeof el === "string" ? losslessCleanup(el) : losslessCleanup(JSON.stringify(el))));

  if (arr.length <= MAX_WATERFILL_ARRAY_ITEMS) {
    const prefixes = items.map((_, i) => `${i === 0 ? "" : "\n\n"}[${i}] `);
    const prefixBytes = prefixes.reduce((sum, p) => sum + utf8Bytes(p), 0);
    if (prefixBytes >= Math.floor(budgetBytes * 0.5)) return undefined;

    const itemSizes = items.map((s) => utf8Bytes(s));
    if (prefixBytes + itemSizes.reduce((sum, n) => sum + n, 0) <= budgetBytes) {
      return { text: items.map((s, i) => `${prefixes[i]}${s}`).join(""), truncated: false };
    }

    const perItemBudgets = waterFillBudgets(itemSizes, budgetBytes - prefixBytes);
    let truncated = false;
    const parts: string[] = [];
    for (let i = 0; i < items.length; i++) {
      const alloc = perItemBudgets[i]!;
      if (itemSizes[i]! <= alloc) {
        parts.push(`${prefixes[i]}${items[i]}`);
      } else {
        truncated = true;
        parts.push(`${prefixes[i]}${headTailSlice(items[i]!, alloc, headRatio)}`);
      }
    }
    return { text: parts.join(""), truncated };
  }

  // Many-item array (> 12 elements): pack clean head items + omitted marker + clean tail items.
  const markerReserve = 64;
  const avail = Math.max(0, budgetBytes - markerReserve);
  if (avail < 128) return undefined;

  const headBudget = Math.floor(avail * headRatio);
  const tailBudget = avail - headBudget;

  const headParts: string[] = [];
  let usedHead = 0;
  let headCount = 0;
  for (let i = 0; i < items.length; i++) {
    const line = `[${i}] ${items[i]}`;
    const cost = utf8Bytes(line) + (headParts.length > 0 ? 1 : 0);
    if (usedHead + cost > headBudget) {
      if (headParts.length === 0 && headBudget >= 96) {
        headParts.push(headTailSlice(line, headBudget, headRatio));
        headCount = 1;
      }
      break;
    }
    headParts.push(line);
    usedHead += cost;
    headCount++;
  }

  const tailParts: string[] = [];
  let usedTail = 0;
  let tailCount = 0;
  for (let i = items.length - 1; i >= headCount; i--) {
    const line = `[${i}] ${items[i]}`;
    const cost = utf8Bytes(line) + (tailParts.length > 0 ? 1 : 0);
    if (usedTail + cost > tailBudget) {
      if (tailParts.length === 0 && tailBudget >= 96) {
        tailParts.unshift(headTailSlice(line, tailBudget, headRatio));
        tailCount = 1;
      }
      break;
    }
    tailParts.unshift(line);
    usedTail += cost;
    tailCount++;
  }

  const omitted = items.length - headCount - tailCount;
  if (omitted <= 0) {
    const all = [...headParts, ...tailParts].join("\n");
    if (utf8Bytes(all) <= budgetBytes) {
      return { text: all, truncated: false };
    }
  }

  const marker = `\n... [${Math.max(1, omitted)} omitted items of ${items.length}] ...\n`;
  const text = `${headParts.join("\n")}${marker}${tailParts.join("\n")}`;
  return { text, truncated: true };
}

function formatTextBlock(
  rawText: string,
  budgetBytes: number,
  headRatio: number,
): { text: string; truncated: boolean } {
  if (utf8Bytes(rawText) <= budgetBytes) {
    return { text: rawText, truncated: false };
  }

  // Try JSON-aware formatting (supporting optional leading headers like `Duration: 38s\n`).
  const split = splitLeadingHeaders(rawText);
  if (split) {
    try {
      const parsed: unknown = JSON.parse(split.jsonText);
      const prefixBytes = utf8Bytes(split.prefix);
      const bodyBudget = Math.max(0, budgetBytes - prefixBytes);

      if (bodyBudget >= 128) {
        if (Array.isArray(parsed)) {
          const formatted = formatJsonArray(parsed, bodyBudget, headRatio);
          if (formatted) {
            return { text: `${split.prefix}${formatted.text}`, truncated: formatted.truncated };
          }
        } else if (parsed !== null && typeof parsed === "object") {
          const formatted = formatJsonObjectSectioned(
            parsed as Record<string, unknown>,
            bodyBudget,
            headRatio,
          );
          if (formatted) {
            return { text: `${split.prefix}${formatted.text}`, truncated: formatted.truncated };
          }
          // Wide flat JSON object (> 20 keys): compact JSON + head/tail slice.
          const compact = `${split.prefix}${losslessCleanup(JSON.stringify(parsed))}`;
          if (utf8Bytes(compact) <= budgetBytes) {
            return { text: compact, truncated: false };
          }
          return { text: headTailSlice(compact, budgetBytes, headRatio), truncated: true };
        }
      }
    } catch {
      // Not valid JSON — fall through to plain-text handling below.
    }
  }

  // Plain-text path: safe lossless cleanup first; only head+tail slice if still over budget.
  const cleaned = losslessCleanup(rawText);
  if (utf8Bytes(cleaned) <= budgetBytes) {
    return { text: cleaned, truncated: false };
  }
  return { text: headTailSlice(cleaned, budgetBytes, headRatio), truncated: true };
}

export interface GuardToolResultOptions {
  /** Override temp directory for overflow files (used in tests). */
  readonly outputDir?: string;
}

/**
 * Bounds the total UTF-8 size of all text blocks in an MCP tool result below `maxOutputBytes`
 * (avoiding `agy acp`'s ~10 KB silent offload cutoff) while preserving maximum signal:
 * - Small results (<= maxOutputBytes total) pass through 100% untouched.
 * - Multi-block results share budget via progressive water-filling.
 * - JSON objects (1..20 keys, including `Duration: Xs\n` prefixed Code Mode output) unescape
 *   multiline strings into clean sections, keeping small keys 100% intact and head+tail trimming
 *   only oversized fields.
 * - JSON arrays preserve clean element boundaries (water-fill for <=12 items, head+tail for >12).
 * - Plain text applies safe lossless cleanup (ANSI/CR/repeated-line collapse, preserving code
 *   indentation) before falling back to line-aware head+tail slicing.
 * - Overflow temp files are written ONLY when actual truncation occurs.
 */
export async function guardToolResultSize(
  result: McpToolCallResult,
  maxOutputBytes: number,
  options?: GuardToolResultOptions,
): Promise<McpToolCallResult> {
  if (maxOutputBytes <= 0) return result;

  const textIndices: number[] = [];
  const textSizes: number[] = [];
  let totalBytes = 0;

  for (let i = 0; i < result.content.length; i++) {
    const item = result.content[i]!;
    if (item.type === "text") {
      const sz = utf8Bytes(item.text);
      textIndices.push(i);
      textSizes.push(sz);
      totalBytes += sz;
    }
  }

  // Case 1: Entire response already fits — return 100% untouched.
  if (textIndices.length === 0 || totalBytes <= maxOutputBytes) {
    return result;
  }

  const headRatio = result.isError ? 0.45 : 0.55;
  const outputDir = options?.outputDir ?? OUTPUT_DIR;
  // Reserve tiny framing cushion when multiple text blocks are serialized together.
  const framingAllowance = textIndices.length > 1 ? (textIndices.length - 1) * 24 : 0;
  const effectiveBudget = Math.max(64, maxOutputBytes - framingAllowance);
  const blockBudgets = waterFillBudgets(textSizes, effectiveBudget);

  const outContent: McpToolContent[] = [...result.content];
  let changed = false;

  for (let idx = 0; idx < textIndices.length; idx++) {
    const contentPos = textIndices[idx]!;
    const item = result.content[contentPos]!;
    if (item.type !== "text") continue;

    const rawBytes = textSizes[idx]!;
    const alloc = blockBudgets[idx]!;
    if (rawBytes <= alloc) continue;

    changed = true;

    // First attempt lossless formatting within the full block allocation (no footer needed if it fits!).
    const attempt = formatTextBlock(item.text, alloc, headRatio);
    if (!attempt.truncated && utf8Bytes(attempt.text) <= alloc) {
      outContent[contentPos] = { type: "text", text: attempt.text };
      continue;
    }

    // Actual truncation required -> persist raw full output to approved temp dir and include footer.
    let savedNote = "";
    try {
      await fs.mkdir(outputDir, { recursive: true });
      const filePath = path.join(outputDir, `tool-${Date.now()}-${crypto.randomUUID().slice(0, 8)}.txt`);
      await fs.writeFile(filePath, item.text, "utf8");
      savedNote = ` Full output saved to: ${filePath}`;
    } catch {
      // If writing temp file fails, still return bounded preview.
    }

    const footer = `\n\n[Output truncated at ${maxOutputBytes} B cap (raw ${rawBytes} B).${savedNote}]`;
    const footerBytes = utf8Bytes(footer);
    const bodyBudget = Math.max(0, alloc - footerBytes);

    let finalText: string;
    if (bodyBudget < 64) {
      finalText = sliceUtf8Prefix(`${attempt.text}${footer}`, alloc, false);
    } else {
      const trimmed = formatTextBlock(item.text, bodyBudget, headRatio);
      finalText = `${trimmed.text}${footer}`;
      if (utf8Bytes(finalText) > alloc) {
        const clippedBody = sliceUtf8Prefix(trimmed.text, Math.max(0, alloc - footerBytes), false);
        finalText = `${clippedBody}${footer}`;
      }
      if (utf8Bytes(finalText) > alloc) {
        finalText = sliceUtf8Prefix(finalText, alloc, false);
      }
    }

    outContent[contentPos] = { type: "text", text: finalText };
  }

  // Final hard safety net across all text blocks combined.
  let finalTotal = 0;
  for (const pos of textIndices) {
    const it = outContent[pos]!;
    if (it.type === "text") finalTotal += utf8Bytes(it.text);
  }
  if (finalTotal > maxOutputBytes) {
    let excess = finalTotal - maxOutputBytes;
    for (let idx = textIndices.length - 1; idx >= 0 && excess > 0; idx--) {
      const pos = textIndices[idx]!;
      const it = outContent[pos]!;
      if (it.type !== "text") continue;
      const curBytes = utf8Bytes(it.text);
      const cut = Math.min(curBytes, excess);
      outContent[pos] = { type: "text", text: sliceUtf8Prefix(it.text, curBytes - cut, false) };
      excess -= cut;
    }
  }

  return changed ? { ...result, content: outContent } : result;
}
