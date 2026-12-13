import { describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX_OUTPUT_CHARS,
  guardToolResultSize,
  headTailSlice,
  losslessCleanup,
  utf8Bytes,
  waterFillBudgets,
} from "../src/mcp/output-guard.js";

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "agy-output-guard-test-"));
}

describe("output-guard (permutation-safe MCP tool output budgeting)", () => {
  test("Case 1: outputs <= budget pass through 100% untouched with no temp file", async () => {
    const dir = await makeTempDir();
    try {
      const raw = JSON.stringify({ ok: true, msg: "hello\nworld" });
      const res = await guardToolResultSize({ content: [{ type: "text", text: raw }], isError: false }, 9_600, {
        outputDir: dir,
      });
      expect(res.content[0]).toEqual({ type: "text", text: raw });
      expect((await fs.readdir(dir)).length).toBe(0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Case 2 + 3: Duration-prefixed JSON that fits after lossless unescaping avoids truncation and temp file", async () => {
    const dir = await makeTempDir();
    try {
      // Lots of newlines and quotes so JSON-escaped form > 9,600 B, but unescaped form < 9,600 B
      const codeLines = Array.from({ length: 180 }, (_, i) => `  const x${i} = "val_${i}";`).join("\n");
      const raw = `Duration: 14s\n${JSON.stringify({ code: codeLines, status: "PASS" })}`;
      // Ensure raw escaped JSON actually exceeds 6,000 B while unescaped fits comfortably
      const budget = utf8Bytes(raw) - 400;
      expect(utf8Bytes(raw)).toBeGreaterThan(budget);

      const res = await guardToolResultSize({ content: [{ type: "text", text: raw }], isError: false }, budget, {
        outputDir: dir,
      });
      const text = (res.content[0] as { type: "text"; text: string }).text;
      expect(utf8Bytes(text)).toBeLessThanOrEqual(budget);
      expect(text).toStartWith("Duration: 14s\n=== code ===\n");
      expect(text).toContain('  const x0 = "val_0";'); // leading indentation preserved verbatim!
      expect(text).toContain('  const x179 = "val_179";');
      expect(text).toContain("=== status ===\nPASS");
      expect(text).not.toContain("Output truncated");
      expect((await fs.readdir(dir)).length).toBe(0);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Case 4: skewed JSON object preserves small fields (first, middle, last) 100% intact and trims only huge fields", async () => {
    const dir = await makeTempDir();
    try {
      const big1 = "HEAD_BIG1\n" + Array.from({ length: 300 }, (_, i) => `line_${i}: some verbose log text`).join("\n") + "\nTAIL_BIG1";
      const big2 = "HEAD_BIG2\n" + Array.from({ length: 300 }, (_, i) => `row_${i}: more verbose log text`).join("\n") + "\nTAIL_BIG2";
      const raw = JSON.stringify({
        big1,
        smallMiddle: "CRITICAL_MIDDLE_VALUE_42",
        exitCode: 0,
        big2,
        smallEnd: "CRITICAL_END_SUMMARY",
      });

      const res = await guardToolResultSize(
        { content: [{ type: "text", text: raw }], isError: false },
        DEFAULT_MAX_OUTPUT_CHARS,
        { outputDir: dir },
      );
      const text = (res.content[0] as { type: "text"; text: string }).text;
      expect(utf8Bytes(text)).toBeLessThanOrEqual(DEFAULT_MAX_OUTPUT_CHARS);
      // Small fields intact regardless of position
      expect(text).toContain("=== smallMiddle ===\nCRITICAL_MIDDLE_VALUE_42");
      expect(text).toContain("=== exitCode ===\n0");
      expect(text).toContain("=== smallEnd ===\nCRITICAL_END_SUMMARY");
      // Both huge fields preserve head AND tail
      expect(text).toContain("HEAD_BIG1");
      expect(text).toContain("TAIL_BIG1");
      expect(text).toContain("HEAD_BIG2");
      expect(text).toContain("TAIL_BIG2");
      // Full overflow saved to temp file
      const files = await fs.readdir(dir);
      expect(files.length).toBe(1);
      expect(text).toContain(files[0]!);
      expect(await fs.readFile(path.join(dir, files[0]!), "utf8")).toBe(raw);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Case 5: wide JSON map (>20 keys) skips section header bloat and uses compact JSON head+tail", async () => {
    const dir = await makeTempDir();
    try {
      const wide: Record<string, string> = {};
      for (let i = 0; i < 250; i++) {
        wide[`key_${String(i).padStart(3, "0")}`] = `value_payload_for_entry_${i}_padding_text`;
      }
      const raw = JSON.stringify(wide, null, 2);
      const res = await guardToolResultSize({ content: [{ type: "text", text: raw }], isError: false }, 4_000, {
        outputDir: dir,
      });
      const text = (res.content[0] as { type: "text"; text: string }).text;
      expect(utf8Bytes(text)).toBeLessThanOrEqual(4_000);
      expect(text).not.toContain("=== key_000 ===");
      expect(text).toContain('"key_000"');
      expect(text).toContain('"key_249"');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Case 6: JSON arrays preserve element boundaries (both <=12 water-fill and >12 head+tail)", async () => {
    const dir = await makeTempDir();
    try {
      // Few-item array with one huge item and two small items
      const smallArr = [
        { title: "HUGE", body: "START_BODY " + "x".repeat(8_000) + " END_BODY" },
        { title: "SMALL_MID", ok: true },
        { title: "SMALL_END", ok: true },
      ];
      const r1 = await guardToolResultSize(
        { content: [{ type: "text", text: JSON.stringify(smallArr) }], isError: false },
        3_000,
        { outputDir: dir },
      );
      const t1 = (r1.content[0] as { type: "text"; text: string }).text;
      expect(utf8Bytes(t1)).toBeLessThanOrEqual(3_000);
      expect(t1).toContain("SMALL_MID");
      expect(t1).toContain("SMALL_END");
      expect(t1).toContain("START_BODY");
      expect(t1).toContain("END_BODY");

      // Many-item array (> 12 elements)
      const manyArr = Array.from({ length: 100 }, (_, i) => ({
        idx: i,
        name: `item_${i}_${"a".repeat(80)}`,
      }));
      const r2 = await guardToolResultSize(
        { content: [{ type: "text", text: JSON.stringify(manyArr) }], isError: false },
        3_000,
        { outputDir: dir },
      );
      const t2 = (r2.content[0] as { type: "text"; text: string }).text;
      expect(utf8Bytes(t2)).toBeLessThanOrEqual(3_000);
      expect(t2).toContain("[0]");
      expect(t2).toContain("[99]");
      expect(t2).toContain("omitted items of 100");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Case 7: plain text strips ANSI/CR, collapses repeated lines while preserving indentation, and keeps head+tail", async () => {
    const dir = await makeTempDir();
    try {
      const noisy = [
        "\x1b[32mSTART_TEST_RUN\x1b[0m",
        "    indentedCodeLine();",
        ...Array.from({ length: 80 }, () => "WARN: retrying transient connection..."),
        "\x1b[31mFAIL: AssertionError at bottom\x1b[0m",
      ].join("\r\n");

      const cleaned = losslessCleanup(noisy);
      expect(cleaned).toContain("    indentedCodeLine();");
      expect(cleaned).toContain("[previous line repeated 79 times]");
      expect(cleaned).not.toContain("\x1b[");
      expect(cleaned).not.toContain("\r");

      // Large non-repeating test output -> head + tail captures both start and bottom failure
      const bigLog =
        "TEST_HEADER_START\n" +
        Array.from({ length: 400 }, (_, i) => `  pass test_${i} [1ms]`).join("\n") +
        "\nFATAL_ERROR_AT_BOTTOM: expected 42 got 0";
      const res = await guardToolResultSize(
        { content: [{ type: "text", text: bigLog }], isError: true },
        3_000,
        { outputDir: dir },
      );
      const text = (res.content[0] as { type: "text"; text: string }).text;
      expect(utf8Bytes(text)).toBeLessThanOrEqual(3_000);
      expect(text).toContain("TEST_HEADER_START");
      expect(text).toContain("FATAL_ERROR_AT_BOTTOM: expected 42 got 0");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Case 8: single giant line + multibyte UTF-8 never splits surrogates or exceeds UTF-8 byte ceiling", async () => {
    const dir = await makeTempDir();
    try {
      // Box-drawing char '─' is 3 UTF-8 bytes; emoji '🚀' is 4 UTF-8 bytes (2 UTF-16 code units)
      const giantLine = "BEGIN_" + "🚀─".repeat(2_000) + "_FINISH";
      const res = await guardToolResultSize(
        { content: [{ type: "text", text: giantLine }], isError: false },
        2_000,
        { outputDir: dir },
      );
      const text = (res.content[0] as { type: "text"; text: string }).text;
      expect(utf8Bytes(text)).toBeLessThanOrEqual(2_000);
      expect(text).toContain("BEGIN_");
      expect(text).toContain("_FINISH");
      // Ensure no broken surrogate pairs
      expect(text.isWellFormed()).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("Case 9: multi-block result.content stays <= total maxOutputBytes via water-filling", async () => {
    const dir = await makeTempDir();
    try {
      const b1 = "BLOCK1_HEAD\n" + "a".repeat(6_000) + "\nBLOCK1_TAIL";
      const b2 = "SMALL_BLOCK_2_INTACT";
      const b3 = "BLOCK3_HEAD\n" + "b".repeat(6_000) + "\nBLOCK3_TAIL";
      const res = await guardToolResultSize(
        {
          content: [
            { type: "text", text: b1 },
            { type: "text", text: b2 },
            { type: "text", text: b3 },
          ],
          isError: false,
        },
        6_000,
        { outputDir: dir },
      );

      const t1 = (res.content[0] as { type: "text"; text: string }).text;
      const t2 = (res.content[1] as { type: "text"; text: string }).text;
      const t3 = (res.content[2] as { type: "text"; text: string }).text;

      expect(utf8Bytes(t1) + utf8Bytes(t2) + utf8Bytes(t3)).toBeLessThanOrEqual(6_000);
      expect(t2).toBe("SMALL_BLOCK_2_INTACT");
      expect(t1).toContain("BLOCK1_HEAD");
      expect(t1).toContain("BLOCK1_TAIL");
      expect(t3).toContain("BLOCK3_HEAD");
      expect(t3).toContain("BLOCK3_TAIL");
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test("waterFillBudgets and headTailSlice invariants", () => {
    expect(waterFillBudgets([100, 5000, 200, 5000], 3000)).toEqual([100, 1350, 200, 1350]);
    const sliced = headTailSlice("A".repeat(500), 200, 0.5);
    expect(utf8Bytes(sliced)).toBeLessThanOrEqual(200);
  });
});
