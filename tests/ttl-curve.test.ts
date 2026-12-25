import { describe, expect, test } from "bun:test";
import type { SessionAnalysis, TurnAnalysis } from "../src/core/analyzer.ts";
import { analyzeTtlCurve } from "../src/core/ttl-curve.ts";
import { formatTtlCurveMd } from "../src/cli/formatters.ts";

function makeTurn(overrides: Partial<TurnAnalysis> & { genIdx: number }): TurnAnalysis {
  return {
    modelLabel: "Gemini 4 Hydrogen",
    freshInputTokens: 5_000,
    cacheReadTokens: 25_000,
    totalInputTokens: 30_000,
    deltaInputTokens: 5_000,
    totalOutputTokens: 500,
    thinkingTokens: 100,
    replyTokens: 400,
    latencyMs: 1_000,
    ttftMs: 200,
    timestampMs: null,
    gapFromPrevMs: 30_000,
    event: "NORMAL",
    precedingTools: [],
    isColdStartSwitch: false,
    ...overrides,
  };
}

function makeSession(conversationId: string, turns: TurnAnalysis[]): SessionAnalysis {
  return {
    conversationId,
    title: `Session ${conversationId}`,
    lastModifiedTime: "2026-12-04T12:00:00Z",
    turnCount: turns.length,
    turn0FreshInput: turns[0]?.freshInputTokens ?? 0,
    turn0EstimatedContext: turns[0]?.totalInputTokens ?? 0,
    turn0OverheadGap: 0,
    peakInputTokens: Math.max(0, ...turns.map((t) => t.totalInputTokens)),
    totalFreshInput: turns.reduce((a, t) => a + t.freshInputTokens, 0),
    totalCacheRead: turns.reduce((a, t) => a + t.cacheReadTokens, 0),
    totalInput: turns.reduce((a, t) => a + t.totalInputTokens, 0),
    totalOutput: turns.reduce((a, t) => a + t.totalOutputTokens, 0),
    totalThinking: turns.reduce((a, t) => a + t.thinkingTokens, 0),
    totalReply: turns.reduce((a, t) => a + t.replyTokens, 0),
    cacheHitRatio: 0.8,
    cacheBustCount: 0,
    ttlCacheBustCount: 0,
    compactionCount: 0,
    longContextTurns: 0,
    turns,
    toolPareto: [],
    topInjections: [],
    models: [...new Set(turns.map((t) => t.modelLabel))],
    primaryModel: turns[0]?.modelLabel ?? null,
    modelsUsed: [...new Set(turns.map((t) => t.modelLabel))],
    isOrchestrator: false,
    modelSwitchCount: 0,
    modelSwitchColdStarts: 0,
    modelSwitchColdFreshTokens: 0,
  };
}

describe("ttl-curve", () => {
  test("calculates retention using prev.totalInputTokens (30k -> 60k with 30k cacheRead = 100% HIT)", () => {
    const session = makeSession("s1", [
      makeTurn({ genIdx: 0, totalInputTokens: 30_000, cacheReadTokens: 0, freshInputTokens: 30_000, gapFromPrevMs: null }),
      makeTurn({
        genIdx: 1,
        totalInputTokens: 60_000,
        cacheReadTokens: 30_000,
        freshInputTokens: 30_000,
        gapFromPrevMs: 60_000,
      }),
    ]);

    const report = analyzeTtlCurve([session]);
    const bucket = report.under200k.buckets.find((b) => b.bucket === "0-2m")!;

    expect(report.totalTransitions).toBe(1);
    expect(bucket.transitions).toBe(1);
    expect(bucket.hits).toBe(1);
    expect(bucket.partials).toBe(0);
    expect(bucket.misses).toBe(0);
    expect(bucket.hitRate).toBe(1);
    expect(bucket.medianRetention).toBe(1);
  });

  test("filters out MODEL_SWITCH, model mismatches, COMPACTION, truncation, small prefixes, and invalid gaps", () => {
    const session = makeSession("s-filters", [
      // t=0: small prefix (< 10k)
      makeTurn({ genIdx: 0, totalInputTokens: 9_999, gapFromPrevMs: null }),
      // t=1: excluded because prev < 10k
      makeTurn({ genIdx: 1, totalInputTokens: 20_000, cacheReadTokens: 9_000, gapFromPrevMs: 10_000 }),
      // t=2: excluded because MODEL_SWITCH event
      makeTurn({
        genIdx: 2,
        modelLabel: "Claude Sonnet",
        totalInputTokens: 25_000,
        cacheReadTokens: 0,
        gapFromPrevMs: 10_000,
        event: "MODEL_SWITCH",
      }),
      // t=3: excluded because prev.modelLabel !== curr.modelLabel even if event !== MODEL_SWITCH
      makeTurn({
        genIdx: 3,
        modelLabel: "Gemini 4 Hydrogen",
        totalInputTokens: 30_000,
        cacheReadTokens: 0,
        gapFromPrevMs: 10_000,
        event: "NORMAL",
      }),
      // t=4: excluded because COMPACTION event
      makeTurn({
        genIdx: 4,
        totalInputTokens: 24_000,
        cacheReadTokens: 20_000,
        gapFromPrevMs: 10_000,
        event: "COMPACTION",
      }),
      // t=5: excluded because silent truncation (< 0.75 * 24_000 = 18_000)
      makeTurn({
        genIdx: 5,
        totalInputTokens: 17_999,
        cacheReadTokens: 15_000,
        gapFromPrevMs: 10_000,
        event: "NORMAL",
      }),
      // t=6: excluded because gapFromPrevMs is null
      makeTurn({
        genIdx: 6,
        totalInputTokens: 20_000,
        cacheReadTokens: 17_000,
        gapFromPrevMs: null,
      }),
      // t=7: excluded because gapFromPrevMs is negative
      makeTurn({
        genIdx: 7,
        totalInputTokens: 25_000,
        cacheReadTokens: 20_000,
        gapFromPrevMs: -500,
      }),
      // t=8: valid clean transition (25_000 -> 30_000, 20_000 cacheRead => 0.80 HIT)
      makeTurn({
        genIdx: 8,
        totalInputTokens: 30_000,
        cacheReadTokens: 20_000,
        gapFromPrevMs: 150_000,
      }),
    ]);

    const report = analyzeTtlCurve([session]);
    expect(report.totalTransitions).toBe(1);
    expect(report.excludedCounts).toEqual({
      modelSwitch: 2,
      modelFilterMismatch: 0,
      belowMinPrevTokens: 1,
      compactionOrTruncation: 2,
      invalidGap: 2,
    });
    const b2to5 = report.under200k.buckets.find((b) => b.bucket === "2-5m")!;
    expect(b2to5.transitions).toBe(1);
    expect(b2to5.hits).toBe(1);
    expect(b2to5.medianRetention).toBeCloseTo(0.8, 6);
  });

  test("applies case-insensitive substring modelFilter", () => {
    const sHydro = makeSession("s-hydro", [
      makeTurn({ genIdx: 0, modelLabel: "Gemini 4 Hydrogen (High)", totalInputTokens: 20_000, gapFromPrevMs: null }),
      makeTurn({ genIdx: 1, modelLabel: "Gemini 4 Hydrogen (High)", totalInputTokens: 25_000, cacheReadTokens: 18_000, gapFromPrevMs: 30_000 }),
    ]);
    const sClaude = makeSession("s-claude", [
      makeTurn({ genIdx: 0, modelLabel: "Claude Opus", totalInputTokens: 20_000, gapFromPrevMs: null }),
      makeTurn({ genIdx: 1, modelLabel: "Claude Opus", totalInputTokens: 25_000, cacheReadTokens: 18_000, gapFromPrevMs: 30_000 }),
    ]);

    const report = analyzeTtlCurve([sHydro, sClaude], { modelFilter: "HYDROGEN" });
    expect(report.modelFilter).toBe("HYDROGEN");
    expect(report.totalTransitions).toBe(1);
    expect(report.sessionsWithTransitions).toBe(1);
    expect(report.excludedCounts.modelFilterMismatch).toBe(1);
  });

  test("maps exact bucket boundaries across all 7 pause intervals", () => {
    const gapsMs = [
      0, // 0-2m
      119_999, // 0-2m
      120_000, // 2-5m
      299_000, // 2-5m
      300_000, // 5-8m
      479_000, // 5-8m
      480_000, // 8-12m
      719_000, // 8-12m
      720_000, // 12-20m
      1_199_000, // 12-20m
      1_200_000, // 20-60m
      3_599_000, // 20-60m
      3_600_000, // >60m
    ];

    const turns: TurnAnalysis[] = [
      makeTurn({ genIdx: 0, totalInputTokens: 20_000, gapFromPrevMs: null }),
    ];
    for (let i = 0; i < gapsMs.length; i++) {
      turns.push(
        makeTurn({
          genIdx: i + 1,
          totalInputTokens: 20_000,
          cacheReadTokens: 16_000,
          gapFromPrevMs: gapsMs[i]!,
        }),
      );
    }

    const report = analyzeTtlCurve([makeSession("s-buckets", turns)]);
    const counts = Object.fromEntries(
      report.under200k.buckets.map((b) => [b.bucket, b.transitions]),
    );

    expect(counts).toEqual({
      "0-2m": 2,
      "2-5m": 2,
      "5-8m": 2,
      "8-12m": 2,
      "12-20m": 2,
      "20-60m": 2,
      ">60m": 1,
    });
  });

  test("stratifies <200k vs >=200k and classifies HIT / PARTIAL / MISS thresholds", () => {
    const sUnder = makeSession("s-under", [
      makeTurn({ genIdx: 0, totalInputTokens: 199_999, gapFromPrevMs: null }),
      // retention = 0.70 exact -> HIT
      makeTurn({
        genIdx: 1,
        totalInputTokens: 210_000,
        cacheReadTokens: Math.ceil(199_999 * 0.70),
        gapFromPrevMs: 30_000,
      }),
    ]);

    const sOver = makeSession("s-over", [
      makeTurn({ genIdx: 0, totalInputTokens: 200_000, gapFromPrevMs: null }),
      // retention = 0.69 (PARTIAL)
      makeTurn({
        genIdx: 1,
        totalInputTokens: 210_000,
        cacheReadTokens: 138_000,
        gapFromPrevMs: 30_000,
      }),
      // prev = 210_000; retention = 0.10 exact -> PARTIAL
      makeTurn({
        genIdx: 2,
        totalInputTokens: 220_000,
        cacheReadTokens: 21_000,
        gapFromPrevMs: 30_000,
      }),
      // prev = 220_000; retention = 0.09 -> MISS
      makeTurn({
        genIdx: 3,
        totalInputTokens: 230_000,
        cacheReadTokens: 19_800,
        gapFromPrevMs: 30_000,
      }),
    ]);

    const report = analyzeTtlCurve([sUnder, sOver]);

    const underBucket = report.under200k.buckets.find((b) => b.bucket === "0-2m")!;
    expect(underBucket.transitions).toBe(1);
    expect(underBucket.hits).toBe(1);
    expect(report.under200k.uniqueSessions).toBe(1);

    const overBucket = report.atOrAbove200k.buckets.find((b) => b.bucket === "0-2m")!;
    expect(overBucket.transitions).toBe(3);
    expect(overBucket.uniqueSessions).toBe(1);
    expect(overBucket.hits).toBe(0);
    expect(overBucket.partials).toBe(2);
    expect(overBucket.misses).toBe(1);
    expect(overBucket.hitRate).toBe(0);
    expect(overBucket.medianRetention).toBeCloseTo(0.1, 6);
  });

  test("computes even/odd medians and sets lowSample flag at N < 15", () => {
    const sessions: SessionAnalysis[] = [];
    // 15 transitions in 0-2m from 15 sessions -> lowSample = false
    for (let i = 0; i < 15; i++) {
      const cacheRead = (i + 1) * 1_000; // retentions: 0.1 .. 1.0 (clamped) over 10_000
      sessions.push(
        makeSession(`s-even-${i}`, [
          makeTurn({ genIdx: 0, totalInputTokens: 10_000, gapFromPrevMs: null }),
          makeTurn({ genIdx: 1, totalInputTokens: 20_000, cacheReadTokens: cacheRead, gapFromPrevMs: 10_000 }),
        ]),
      );
    }
    // 4 transitions in 2-5m (even count: 0.2, 0.4, 0.6, 0.8 -> median = 0.5) -> lowSample = true
    sessions.push(
      makeSession("s-odd-even", [
        makeTurn({ genIdx: 0, totalInputTokens: 10_000, gapFromPrevMs: null }),
        makeTurn({ genIdx: 1, totalInputTokens: 10_000, cacheReadTokens: 8_000, gapFromPrevMs: 150_000 }),
        makeTurn({ genIdx: 2, totalInputTokens: 10_000, cacheReadTokens: 2_000, gapFromPrevMs: 150_000 }),
        makeTurn({ genIdx: 3, totalInputTokens: 10_000, cacheReadTokens: 6_000, gapFromPrevMs: 150_000 }),
        makeTurn({ genIdx: 4, totalInputTokens: 10_000, cacheReadTokens: 4_000, gapFromPrevMs: 150_000 }),
      ]),
    );

    const report = analyzeTtlCurve(sessions);
    const b0 = report.under200k.buckets.find((b) => b.bucket === "0-2m")!;
    const b1 = report.under200k.buckets.find((b) => b.bucket === "2-5m")!;

    expect(b0.transitions).toBe(15);
    expect(b0.uniqueSessions).toBe(15);
    expect(b0.lowSample).toBe(false);
    // sorted 15 values: 0.1..0.9, 1.0x6 -> 8th value (idx 7) is 0.8
    expect(b0.medianRetention).toBeCloseTo(0.8, 6);

    expect(b1.transitions).toBe(4);
    expect(b1.uniqueSessions).toBe(1);
    expect(b1.lowSample).toBe(true);
    expect(b1.medianRetention).toBeCloseTo(0.5, 6);

    const md = formatTtlCurveMd(report);
    expect(md).toContain("## Contexto < 200k");
    expect(md).toContain("## Contexto >= 200k");
    expect(md).toContain("[low sample]");
    expect(md).toContain("| `0-2m` | <120s | 15 | 15 |");
    expect(md).toContain("| ok |");
  });
});
