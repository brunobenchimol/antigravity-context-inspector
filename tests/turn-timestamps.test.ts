import { describe, expect, test } from "bun:test";
import { analyzeSession } from "../src/core/analyzer.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";
import { analyzeTtlCurve } from "../src/core/ttl-curve.ts";
import {
  STEP_TYPE_PLANNER_RESPONSE,
  computeStrictTurnGapMs,
  extractPlannerStepTimestamps,
  resolveTurnTimestampSpan,
} from "../src/core/turn-timestamps.ts";

function encodeVarint(val: number | bigint): number[] {
  let n = BigInt(val);
  const out: number[] = [];
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return out;
}

function encodeBytesField(field: number, bytes: Uint8Array): Uint8Array {
  const tag = encodeVarint((field << 3) | 2);
  const len = encodeVarint(bytes.length);
  const out = new Uint8Array(tag.length + len.length + bytes.length);
  out.set(tag, 0);
  out.set(len, tag.length);
  out.set(bytes, tag.length + len.length);
  return out;
}

function encodeVarintField(field: number, value: number | bigint): Uint8Array {
  const tag = encodeVarint((field << 3) | 0);
  const val = encodeVarint(value);
  return new Uint8Array([...tag, ...val]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function encodeTimestamp(ms: number): Uint8Array {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return concatBytes(encodeVarintField(1, sec), encodeVarintField(2, nanos));
}

function encodeStepPayloadWithMeta(createdAtMs: number | null, completedAtMs: number | null): Uint8Array {
  const metaParts: Uint8Array[] = [];
  if (createdAtMs !== null) metaParts.push(encodeBytesField(1, encodeTimestamp(createdAtMs)));
  if (completedAtMs !== null) metaParts.push(encodeBytesField(8, encodeTimestamp(completedAtMs)));
  return encodeBytesField(5, concatBytes(...metaParts));
}

function makeTurn(overrides: Partial<GenTurnTelemetry> & { genIdx: number }): GenTurnTelemetry {
  const fresh = overrides.freshInputTokens ?? 1000;
  const cache = overrides.cacheReadTokens ?? 0;
  return {
    stepIndices: [overrides.genIdx * 2 + 1],
    modelId: "model-alpha",
    modelLabel: "Model Alpha",
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: 200,
    thinkingTokens: 100,
    replyTokens: 100,
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
    latencyMs: 1000,
    ttftMs: 250,
    ...overrides,
  };
}

function makeTool(overrides: Partial<ToolStepRecord> & { stepIdx: number }): ToolStepRecord {
  return {
    stepType: 132,
    status: 3,
    hasError: false,
    callId: `call_${overrides.stepIdx}`,
    toolName: "read_file",
    target: "src/index.ts",
    argsBytes: 50,
    resultBytes: 500,
    payloadBytes: 600,
    spilledToDisk: false,
    createdAtMs: null,
    completedAtMs: null,
    genIdxRef: null,
    ...overrides,
  };
}

describe("turn-timestamps", () => {
  test("extracts native PLANNER_RESPONSE timestamps without tool_calls and prefers planner over child tool step", () => {
    const baseMs = Date.UTC(2026, 11, 29, 3, 28, 38, 434);
    const plannerEndMs = baseMs + 9_062;
    const childToolStartMs = baseMs + 7_017; // shifted +7s relative to planner start
    const childToolEndMs = baseMs + 9_073;
    const finalTurnStartMs = baseMs + 60_000;
    const finalTurnEndMs = finalTurnStartMs + 12_000;

    const plannerTimestamps = extractPlannerStepTimestamps([
      {
        idx: 1,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(baseMs, plannerEndMs),
      },
      {
        idx: 2,
        step_type: 132,
        step_payload: encodeStepPayloadWithMeta(childToolStartMs, childToolEndMs),
      },
      {
        idx: 3,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(finalTurnStartMs, finalTurnEndMs),
      },
    ]);

    expect(plannerTimestamps.size).toBe(2);
    expect(plannerTimestamps.has(2)).toBe(false);

    const toolSteps = [
      makeTool({
        stepIdx: 2,
        createdAtMs: childToolStartMs,
        completedAtMs: childToolEndMs,
        genIdxRef: 0,
      }),
    ];

    const analysis = analyzeSession(
      { conversationId: "s-planner", title: "Planner TS", lastModifiedTime: "" },
      [
        makeTurn({ genIdx: 0, stepIndices: [1, 2], freshInputTokens: 30_000, cacheReadTokens: 0 }),
        makeTurn({ genIdx: 1, stepIndices: [3], freshInputTokens: 2_000, cacheReadTokens: 30_000 }),
      ],
      toolSteps,
      { plannerTimestamps },
    );

    // Displayed Time matches PLANNER_RESPONSE.createdAtMs, not the shifted child tool timestamp
    expect(analysis.turns[0]?.timestampMs).toBe(baseMs);
    // Final turn without tool_calls still gets its exact native timestamp
    expect(analysis.turns[1]?.timestampMs).toBe(finalTurnStartMs);
    // Gap uses end(T0) -> start(T1)
    expect(analysis.turns[1]?.gapFromPrevMs).toBe(finalTurnStartMs - plannerEndMs);
  });

  test("strictly forbids gap carry-over across a null-timestamp turn (never emits CACHE_BUST_IDLE)", () => {
    const t66Start = Date.UTC(2026, 11, 29, 4, 34, 20, 0);
    const t66End = Date.UTC(2026, 11, 29, 4, 34, 28, 0);
    const t68Start = Date.UTC(2026, 11, 29, 4, 39, 39, 0); // +311s from t66End
    const t68End = t68Start + 5_000;

    const plannerTimestamps = extractPlannerStepTimestamps([
      {
        idx: 10,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(t66Start, t66End),
      },
      // step 11 intentionally has no timestamp (null)
      {
        idx: 12,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(t68Start, t68End),
      },
    ]);

    const analysis = analyzeSession(
      { conversationId: "s-no-carry", title: "No Carry Over", lastModifiedTime: "" },
      [
        makeTurn({ genIdx: 66, stepIndices: [10], freshInputTokens: 200_000, cacheReadTokens: 0 }),
        makeTurn({ genIdx: 67, stepIndices: [11], freshInputTokens: 1_000, cacheReadTokens: 200_000 }),
        // Full cache miss after a null-timestamp turn: must NOT carry over 311s from T66
        makeTurn({ genIdx: 68, stepIndices: [12], freshInputTokens: 202_000, cacheReadTokens: 0 }),
      ],
      [],
      { plannerTimestamps },
    );

    expect(analysis.turns[0]?.timestampMs).toBe(t66Start);
    expect(analysis.turns[1]?.timestampMs).toBeNull();
    expect(analysis.turns[1]?.gapFromPrevMs).toBeNull();
    expect(analysis.turns[2]?.timestampMs).toBe(t68Start);
    expect(analysis.turns[2]?.gapFromPrevMs).toBeNull();
    expect(analysis.turns[2]?.event).toBe("CACHE_BUST");
    expect(analysis.ttlCacheBustCount).toBe(0);
  });

  test("returns null gap on negative clock skew instead of clamping to 0", () => {
    const prev = { startMs: 1_700_000_100_000, endMs: 1_700_000_110_000, source: "planner" as const };
    const curr = { startMs: 1_700_000_105_000, endMs: 1_700_000_115_000, source: "planner" as const };
    expect(computeStrictTurnGapMs(prev, curr)).toBeNull();

    const missing = resolveTurnTimestampSpan([99], new Map(), []);
    expect(missing).toEqual({ startMs: null, endMs: null, source: "none" });
    expect(computeStrictTurnGapMs(missing, curr)).toBeNull();
  });

  test("uses end->start semantics so long generation duration does not inflate idle gap bucket", () => {
    const t0Start = Date.UTC(2026, 11, 29, 3, 33, 29, 432);
    const t0End = t0Start + 185_282; // 185s model generation
    const t1Start = t0End + 45; // only 45ms real idle time
    const t1End = t1Start + 11_000;

    const plannerTimestamps = extractPlannerStepTimestamps([
      {
        idx: 1,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(t0Start, t0End),
      },
      {
        idx: 2,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(t1Start, t1End),
      },
    ]);

    const analysis = analyzeSession(
      { conversationId: "s-long-gen", title: "Long Gen", lastModifiedTime: "" },
      [
        makeTurn({ genIdx: 0, stepIndices: [1], freshInputTokens: 20_000, cacheReadTokens: 200_000 }),
        makeTurn({ genIdx: 1, stepIndices: [2], freshInputTokens: 2_000, cacheReadTokens: 220_000 }),
      ],
      [],
      { plannerTimestamps },
    );

    expect(analysis.turns[1]?.gapFromPrevMs).toBe(45);
    const curve = analyzeTtlCurve([analysis]);
    expect(curve.atOrAbove200k.buckets.find((b) => b.bucket === "0-2m")?.transitions).toBe(1);
    expect(curve.atOrAbove200k.buckets.find((b) => b.bucket === "2-5m")?.transitions).toBe(0);
  });

  test("records TTL Curve transition across final planner reply without tool_calls after >10m pause", () => {
    const tPrevStart = Date.UTC(2026, 11, 29, 3, 36, 34, 0);
    const tPrevEnd = Date.UTC(2026, 11, 29, 3, 36, 34, 0); // pause = 781s (13m01s)
    const tNextStart = tPrevEnd + 781_000;
    const tNextEnd = tNextStart + 15_000;

    const plannerTimestamps = extractPlannerStepTimestamps([
      {
        idx: 75,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(tPrevStart, tPrevEnd),
      },
      {
        idx: 77,
        step_type: STEP_TYPE_PLANNER_RESPONSE,
        step_payload: encodeStepPayloadWithMeta(tNextStart, tNextEnd),
      },
    ]);

    const analysis = analyzeSession(
      { conversationId: "s-ttl-pause", title: "TTL Pause", lastModifiedTime: "" },
      [
        makeTurn({
          genIdx: 13,
          stepIndices: [75], // no tool_calls
          freshInputTokens: 32_284,
          cacheReadTokens: 233_665, // total = 265,949
        }),
        makeTurn({
          genIdx: 14,
          stepIndices: [77, 78],
          freshInputTokens: 2_581,
          cacheReadTokens: 263_290, // 99.0% retention
        }),
      ],
      [],
      { plannerTimestamps },
    );

    expect(analysis.turns[1]?.gapFromPrevMs).toBe(781_000);

    const curve = analyzeTtlCurve([analysis]);
    expect(curve.excludedCounts.invalidGap).toBe(0);
    const bucket = curve.atOrAbove200k.buckets.find((b) => b.bucket === "12-20m")!;
    expect(bucket.transitions).toBe(1);
    expect(bucket.hits).toBe(1);
    expect(bucket.hitRate).toBe(1);
    expect(bucket.medianRetention).toBeCloseTo(263_290 / 265_949, 4);
  });
});
