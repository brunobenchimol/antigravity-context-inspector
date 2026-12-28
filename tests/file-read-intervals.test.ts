import { describe, expect, test } from "bun:test";
import type { SessionAnalysis, TurnAnalysis, TurnEvent } from "../src/core/analyzer.ts";
import { analyzeContextBreakdown, type ContextStepRef } from "../src/core/context-breakdown.ts";
import {
  extractReadArgsMeta,
  FileReadIntervalTracker,
  mergeReadRangeMeta,
  parseReadResultMeta,
  partitionReadTokens,
  resolveEffectiveReadInterval,
} from "../src/core/file-read-intervals.ts";
import { buildSessionHygiene } from "../src/core/session-hygiene.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";

function makeToolStep(
  stepIdx: number,
  toolName: string,
  opts: {
    path?: string;
    callId?: string;
    argsJson?: string;
    resultText?: string;
    resultBytes?: number;
    genIdxRef?: number | null;
  } = {},
): ToolStepRecord {
  const argsJson = opts.argsJson ?? JSON.stringify(opts.path ? { Path: opts.path } : {});
  const argsMeta = extractReadArgsMeta(argsJson);
  const resMeta = opts.resultText !== undefined ? parseReadResultMeta(opts.resultText) : null;
  const resultBytes =
    opts.resultBytes ?? (opts.resultText !== undefined ? new TextEncoder().encode(opts.resultText).length : 0);

  return {
    stepIdx,
    stepType: 132,
    status: 3,
    hasError: false,
    callId: opts.callId ?? `call_${stepIdx}`,
    toolName,
    target: opts.path ?? toolName,
    ...(opts.path ? { targetPath: opts.path } : {}),
    argsBytes: new TextEncoder().encode(argsJson).length,
    resultBytes,
    payloadBytes: argsJson.length + resultBytes + 64,
    spilledToDisk: false,
    createdAtMs: 1_700_000_000_000 + stepIdx * 1000,
    completedAtMs: 1_700_000_000_200 + stepIdx * 1000,
    genIdxRef: opts.genIdxRef ?? null,
    ...(toolName === "read_file" || toolName === "view_file"
      ? { readRange: mergeReadRangeMeta(argsMeta, resMeta) }
      : {}),
  };
}

function makeTurn(
  genIdx: number,
  totalInputTokens: number,
  event: TurnEvent = "NORMAL",
  precedingTools: ToolStepRecord[] = [],
): TurnAnalysis {
  return {
    genIdx,
    modelId: "test-model",
    modelLabel: "Test Model",
    freshInputTokens: genIdx === 0 ? totalInputTokens : Math.max(0, totalInputTokens - 10_000),
    cacheReadTokens: genIdx === 0 ? 0 : 10_000,
    totalInputTokens,
    deltaInputTokens: 0,
    totalOutputTokens: 100,
    thinkingTokens: 0,
    replyTokens: 100,
    latencyMs: 500,
    ttftMs: 100,
    timestampMs: 1_700_000_000_000 + genIdx * 10_000,
    gapFromPrevMs: genIdx === 0 ? null : 10_000,
    event,
    precedingTools,
    isColdStartSwitch: false,
  };
}

function makeAnalysis(turns: TurnAnalysis[]): SessionAnalysis {
  const peak = Math.max(0, ...turns.map((t) => t.totalInputTokens));
  return {
    conversationId: "test-interval-session",
    title: "Interval Dedup Test",
    lastModifiedTime: "2026-12-27T00:00:00.000Z",
    turnCount: turns.length,
    turn0FreshInput: turns[0]?.freshInputTokens ?? 0,
    turn0EstimatedContext: turns[0]?.totalInputTokens ?? 0,
    turn0OverheadGap: 0,
    peakInputTokens: peak,
    totalFreshInput: turns.reduce((a, b) => a + b.freshInputTokens, 0),
    totalCacheRead: turns.reduce((a, b) => a + b.cacheReadTokens, 0),
    totalInput: turns.reduce((a, b) => a + b.totalInputTokens, 0),
    totalOutput: turns.length * 100,
    totalThinking: 0,
    totalReply: turns.length * 100,
    cacheHitRatio: 0.8,
    cacheBustCount: 0,
    ttlCacheBustCount: 0,
    compactionCount: turns.filter((t) => t.event === "COMPACTION").length,
    longContextTurns: 0,
    turns,
    toolPareto: [],
    topInjections: [],
    models: ["Test Model"],
    primaryModel: "Test Model",
    modelsUsed: ["Test Model"],
    isOrchestrator: false,
    modelSwitchCount: 0,
    modelSwitchColdStarts: 0,
    modelSwitchColdFreshTokens: 0,
  };
}

function makeLines(start: number, count: number): string {
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(`line ${start + i}`);
  return out.join("\n") + "\n";
}

function encodeVarint(val: number): Uint8Array {
  const bytes: number[] = [];
  let v = val >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return new Uint8Array(bytes);
}

function wrapVarint(field: number, val: number): Uint8Array {
  return concatBytes(encodeVarint((field << 3) | 0), encodeVarint(val));
}

function wrapBytes(field: number, data: Uint8Array): Uint8Array {
  return concatBytes(encodeVarint((field << 3) | 2), encodeVarint(data.length), data);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function wrapStr(field: number, s: string): Uint8Array {
  return wrapBytes(field, new TextEncoder().encode(s));
}

function buildSnapshotBlob(totalInputTokens: number, messages: Uint8Array[]): Uint8Array {
  const usage = concatBytes(wrapVarint(2, Math.floor(totalInputTokens / 2)), wrapVarint(5, totalInputTokens - Math.floor(totalInputTokens / 2)));
  const inner = concatBytes(wrapBytes(4, usage), ...messages.map((m) => wrapBytes(2, m)));
  return wrapBytes(1, inner);
}

function buildRole2Msg(stepIdx: number, tokens: number, toolCalls: Array<{ callId: string; toolName: string; argsJson: string }>): Uint8Array {
  const tcBytes = toolCalls.map((tc) =>
    wrapBytes(6, concatBytes(wrapStr(1, tc.callId), wrapStr(2, tc.toolName), wrapStr(3, tc.argsJson))),
  );
  return concatBytes(wrapVarint(2, 2), wrapVarint(4, tokens), wrapVarint(18, stepIdx), ...tcBytes);
}

function buildRole4Msg(stepIdx: number, tokens: number, callId: string, resultText: string): Uint8Array {
  return concatBytes(
    wrapVarint(2, 4),
    wrapVarint(4, tokens),
    wrapVarint(18, stepIdx),
    wrapStr(7, callId),
    wrapStr(3, resultText),
  );
}

describe("file-read-intervals", () => {
  test("(a) disjoint paginated reads (1-500, 501-1000, 1001-1413) produce 0 duplicates and DUPLICATE_READ_BLOAT OK", () => {
    const filePath = "/repo/docs/manual.md";
    const s1 = makeToolStep(1, "read_file", {
      path: filePath,
      argsJson: JSON.stringify({ Path: filePath, StartLine: 1, EndLine: 500 }),
      resultText: `Showing lines 1-500 of 1413\n${makeLines(1, 500)}`,
      resultBytes: 33_000,
    });
    const s2 = makeToolStep(2, "read_file", {
      path: filePath,
      argsJson: JSON.stringify({ Path: filePath, StartLine: 501, EndLine: 1000 }),
      resultText: `Showing lines 501-1000 of 1413\n${makeLines(501, 500)}`,
      resultBytes: 33_000,
    });
    const s3 = makeToolStep(3, "read_file", {
      path: filePath,
      argsJson: JSON.stringify({ Path: filePath, StartLine: 1001, EndLine: 1413 }),
      resultText: `Showing lines 1001-1413 of 1413\n${makeLines(1001, 413)}`,
      resultBytes: 27_000,
    });

    const blob = buildSnapshotBlob(30_000, [
      buildRole2Msg(1, 300, [
        { callId: "call_1", toolName: "read_file", argsJson: JSON.stringify({ Path: filePath, StartLine: 1, EndLine: 500 }) },
        { callId: "call_2", toolName: "read_file", argsJson: JSON.stringify({ Path: filePath, StartLine: 501, EndLine: 1000 }) },
        { callId: "call_3", toolName: "read_file", argsJson: JSON.stringify({ Path: filePath, StartLine: 1001, EndLine: 1413 }) },
      ]),
      buildRole4Msg(1, 10_000, "call_1", `Showing lines 1-500 of 1413\n${makeLines(1, 500)}`),
      buildRole4Msg(2, 10_000, "call_2", `Showing lines 501-1000 of 1413\n${makeLines(501, 500)}`),
      buildRole4Msg(3, 9_700, "call_3", `Showing lines 1001-1413 of 1413\n${makeLines(1001, 413)}`),
    ]);

    const analysis = makeAnalysis([makeTurn(0, 10_000), makeTurn(1, 30_000, "NORMAL", [s1, s2, s3])]);
    const steps: ContextStepRef[] = [s1, s2, s3].map((ts) => ({ stepIdx: ts.stepIdx, stepType: 132, toolStep: ts }));
    const breakdown = analyzeContextBreakdown({ analysis, lastGenBlob: blob, steps });

    const uniq = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Unique)");
    const pag = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Paginated)");
    const dup = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Duplicate)");

    expect(uniq?.count).toBe(1);
    expect(pag?.count).toBe(2);
    expect(dup).toBeUndefined();
    expect(breakdown.topDuplicateFiles).toEqual([]);
    expect(breakdown.fixedOverheadTotal + breakdown.dynamicTotal).toBe(30_000);

    const hygiene = buildSessionHygiene(analysis, [s1, s2, s3], breakdown);
    expect(hygiene.activeWindow.duplicateReadsTokens).toBe(0);
    expect(hygiene.activeWindow.paginatedReadsCount).toBe(2);
    expect(hygiene.alerts.find((a) => a.code === "DUPLICATE_READ_BLOAT")?.severity).toBe("OK");
  });

  test("(b) partial overlap (1-500, 400-900) duplicates exactly 101/501 and sums to 100% of tokens", () => {
    const tracker = new FileReadIntervalTracker();
    const first = tracker.recordRead("/repo/a.md", { startLine: 1, endLine: 500, returnedLineCount: 500 });
    expect(first.kind).toBe("unique");

    const second = tracker.recordRead("/repo/a.md", { startLine: 400, endLine: 900, returnedLineCount: 501 });
    expect(second.kind).toBe("partial");
    expect(second.overlapLines).toBe(101);
    expect(second.totalLines).toBe(501);
    expect(second.hasDuplicate).toBe(true);

    const tokens = 10_000;
    const part = partitionReadTokens(tokens, second);
    const expectedDup = Math.round(tokens * (101 / 501));
    expect(part.uniqueTokens).toBe(0);
    expect(part.duplicateTokens).toBe(expectedDup);
    expect(part.paginatedTokens).toBe(tokens - expectedDup);
    expect(part.uniqueTokens + part.paginatedTokens + part.duplicateTokens).toBe(tokens);
  });

  test("(c) repeated full read without StartLine/EndLine and without edit triggers DUPLICATE_READ_BLOAT", () => {
    const filePath = "/repo/large.md";
    const s1 = makeToolStep(1, "read_file", { path: filePath, resultBytes: 85_000 });
    const s2 = makeToolStep(2, "read_file", { path: filePath, resultBytes: 85_000 });
    const steps: ContextStepRef[] = [s1, s2].map((ts) => ({ stepIdx: ts.stepIdx, stepType: 132, toolStep: ts }));
    const analysis = makeAnalysis([makeTurn(0, 15_000), makeTurn(1, 66_515, "NORMAL", [s1, s2])]);
    const breakdown = analyzeContextBreakdown({ analysis, lastGenBlob: null, steps });

    const uniq = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Unique)");
    const dup = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Duplicate)");
    const pag = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Paginated)");

    expect(uniq?.count).toBe(1);
    expect(dup?.count).toBe(1);
    expect(pag).toBeUndefined();
    expect(breakdown.topDuplicateFiles.length).toBe(1);
    expect(breakdown.fixedOverheadTotal + breakdown.dynamicTotal).toBe(66_515);

    const hygiene = buildSessionHygiene(analysis, [s1, s2], breakdown);
    expect(hygiene.alerts.find((a) => a.code === "DUPLICATE_READ_BLOAT")?.severity).toBe("HIGH");
  });

  test("(d) edit_file and write_file invalidate tracked intervals for the normalized path", () => {
    const tracker = new FileReadIntervalTracker();
    expect(tracker.recordRead("C:\\Repo\\src\\a.ts", { startLine: 1, endLine: 200 }).kind).toBe("unique");
    tracker.invalidate("c:/Repo/src/a.ts");
    const afterEdit = tracker.recordRead("C:/Repo/src/a.ts", { startLine: 1, endLine: 200 });
    expect(afterEdit.kind).toBe("unique");
    expect(afterEdit.hasDuplicate).toBe(false);

    // Also verify end-to-end inside steps-fallback
    const s1 = makeToolStep(1, "read_file", { path: "C:\\Repo\\src\\a.ts", resultBytes: 3300 });
    const s2 = makeToolStep(2, "edit_file", { path: "c:/Repo/src/a.ts", resultBytes: 200 });
    const s3 = makeToolStep(3, "read_file", { path: "C:\\Repo\\src\\a.ts", resultBytes: 3300 });
    const analysis = makeAnalysis([makeTurn(0, 5_000), makeTurn(1, 7_500, "NORMAL", [s1, s2, s3])]);
    const steps: ContextStepRef[] = [s1, s2, s3].map((ts) => ({ stepIdx: ts.stepIdx, stepType: 132, toolStep: ts }));
    const breakdown = analyzeContextBreakdown({ analysis, lastGenBlob: null, steps });

    expect(breakdown.topDuplicateFiles).toEqual([]);
    expect(breakdown.dynamicCategories.find((c) => c.category === "File Reads (Duplicate)")).toBeUndefined();
    expect(breakdown.dynamicCategories.find((c) => c.category === "File Reads (Unique)")?.count).toBe(2);
  });

  test("(e) missing EndLine or truncated Partial read closes finite interval with no NaN or Infinity", () => {
    const truncated = parseReadResultMeta(
      `Partial read (lines 6000-6650 of 12260). Showing bytes 0-46080 of 46390 in this line range.\n${makeLines(6000, 648)}`,
    );
    expect(truncated.isTruncated).toBe(true);
    expect(truncated.returnedLineCount).toBe(648);

    const truncatedInterval = resolveEffectiveReadInterval(
      mergeReadRangeMeta({ startLine: 6000, endLine: 6650 }, truncated),
    );
    expect(truncatedInterval).toEqual({ kind: "range", start: 6000, end: 6647, totalLines: 648 });

    // Missing EndLine derives finite end from returnedLineCount
    const openEndInterval = resolveEffectiveReadInterval({
      startLine: 100,
      endLine: null,
      returnedLineCount: 120,
      isTruncated: false,
    });
    expect(openEndInterval).toEqual({ kind: "range", start: 100, end: 219, totalLines: 120 });

    // Neither range nor returnedLineCount -> full fallback without NaN/Infinity
    const fullFallback = resolveEffectiveReadInterval({
      startLine: null,
      endLine: null,
      returnedLineCount: null,
      isTruncated: false,
    });
    expect(fullFallback).toEqual({ kind: "full" });
    const part = partitionReadTokens(500, {
      normalizedPath: "/a.md",
      kind: "duplicate",
      overlapLines: 0,
      totalLines: null,
      hasDuplicate: true,
      interval: fullFallback,
    });
    expect(Number.isFinite(part.duplicateTokens)).toBe(true);
    expect(Number.isNaN(part.paginatedTokens)).toBe(false);
    expect(part.duplicateTokens).toBe(500);
  });

  test("(f) intervals reset after COMPACTION (only active post-compaction blocks counted)", () => {
    const filePath = "/repo/spec.md";
    const preRead = makeToolStep(1, "read_file", {
      path: filePath,
      argsJson: JSON.stringify({ Path: filePath, StartLine: 1, EndLine: 200 }),
      resultText: `Showing lines 1-200 of 500\n${makeLines(1, 200)}`,
      resultBytes: 6600,
    });
    const postRead = makeToolStep(5, "read_file", {
      path: filePath,
      argsJson: JSON.stringify({ Path: filePath, StartLine: 1, EndLine: 200 }),
      resultText: `Showing lines 1-200 of 500\n${makeLines(1, 200)}`,
      resultBytes: 6600,
    });

    const analysis = makeAnalysis([
      makeTurn(0, 10_000),
      makeTurn(1, 15_000, "NORMAL", [preRead]),
      makeTurn(2, 8_000, "COMPACTION"),
      makeTurn(3, 10_500, "NORMAL", [postRead]),
    ]);
    const steps: ContextStepRef[] = [preRead, postRead].map((ts) => ({
      stepIdx: ts.stepIdx,
      stepType: 132,
      toolStep: ts,
    }));

    const breakdown = analyzeContextBreakdown({ analysis, lastGenBlob: null, steps });
    expect(breakdown.topDuplicateFiles).toEqual([]);
    expect(breakdown.dynamicCategories.find((c) => c.category === "File Reads (Duplicate)")).toBeUndefined();
    expect(breakdown.dynamicCategories.find((c) => c.category === "File Reads (Unique)")?.count).toBe(1);
  });
});
