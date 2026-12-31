import { describe, expect, test } from "bun:test";
import { analyzeSession, compareRoutingModes } from "../src/core/analyzer.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";

function makeTurn(overrides: Partial<GenTurnTelemetry> & { genIdx: number }): GenTurnTelemetry {
  const fresh = overrides.freshInputTokens ?? 1000;
  const cache = overrides.cacheReadTokens ?? 0;
  return {
    stepIndices: [overrides.genIdx * 2 + 1, overrides.genIdx * 2 + 2],
    modelId: "gemini-4-neon",
    modelLabel: "Gemini 4 Neon",
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: 200,
    thinkingTokens: 150,
    replyTokens: 50,
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
    latencyMs: 1000,
    ttftMs: 300,
    ...overrides,
  };
}

function makeTool(overrides: Partial<ToolStepRecord> & { stepIdx: number; toolName: string }): ToolStepRecord {
  return {
    stepType: 132,
    status: 3,
    hasError: false,
    callId: `call_${overrides.stepIdx}`,
    target: "file.ts",
    argsBytes: 100,
    resultBytes: 4000,
    payloadBytes: 4200,
    spilledToDisk: false,
    createdAtMs: 1_700_000_000_000,
    completedAtMs: 1_700_000_001_000,
    genIdxRef: null,
    ...overrides,
  };
}

describe("forensic session analyzer", () => {
  test("detecta cache bust por ociosidade (>=5m), compactação e atribui custo quadrático até compactação", () => {
    const t0 = 1_700_000_000_000;
    const turns: GenTurnTelemetry[] = [
      makeTurn({ genIdx: 0, stepIndices: [1, 2], freshInputTokens: 50_000, cacheReadTokens: 0 }),
      makeTurn({ genIdx: 1, stepIndices: [3, 4], freshInputTokens: 10_000, cacheReadTokens: 50_000 }),
      // Pausa de 6 min -> CACHE_BUST_IDLE
      makeTurn({ genIdx: 2, stepIndices: [5, 6], freshInputTokens: 62_000, cacheReadTokens: 0 }),
      // Compactação (-42k tokens)
      makeTurn({ genIdx: 3, stepIndices: [7, 8], freshInputTokens: 20_000, cacheReadTokens: 0 }),
    ];

    const tools: ToolStepRecord[] = [
      makeTool({
        stepIdx: 2,
        toolName: "read_file",
        target: "AGENTS.md",
        genIdxRef: 0,
        createdAtMs: t0,
        completedAtMs: t0 + 1_000,
      }),
      makeTool({
        stepIdx: 4,
        toolName: "run_command",
        target: "bun test",
        genIdxRef: 1,
        createdAtMs: t0 + 5_000,
        completedAtMs: t0 + 6_000,
      }),
      makeTool({
        stepIdx: 6,
        toolName: "edit_file",
        target: "src/index.ts",
        genIdxRef: 2,
        createdAtMs: t0 + 400_000, // > 5 min após step 4
        completedAtMs: t0 + 401_000,
      }),
    ];

    const res = analyzeSession(
      { conversationId: "test-1", title: "Teste", lastModifiedTime: "2026-11-29" },
      turns,
      tools,
    );

    expect(res.turn0FreshInput).toBe(50_000);
    expect(res.cacheBustCount).toBe(1);
    expect(res.ttlCacheBustCount).toBe(1);
    expect(res.turns[2]?.event).toBe("CACHE_BUST_IDLE");
    expect(res.compactionCount).toBe(1);

    // read_file injetou +10k no turno 1; compactação ocorre no turno 3 -> 2 turnos restantes (1 e 2) = 20k AUC
    const readPareto = res.toolPareto.find((p) => p.toolName === "read_file");
    expect(readPareto?.attributedDeltaTokens).toBe(10_000);
    expect(readPareto?.quadraticTokenCost).toBe(20_000);
  });
  
  test("compara Orchestrator vs. Modelo Fixo e isola custo de cold-start em MODEL_SWITCH", () => {
    const orchTurns: GenTurnTelemetry[] = [
      makeTurn({ genIdx: 0, modelId: "neon", modelLabel: "Neon", freshInputTokens: 30_000, cacheReadTokens: 0 }),
      makeTurn({ genIdx: 1, modelId: "neon", modelLabel: "Neon", freshInputTokens: 5_000, cacheReadTokens: 30_000 }),
      // Troca com cold-start total
      makeTurn({ genIdx: 2, modelId: "hydrogen", modelLabel: "Hydrogen", freshInputTokens: 40_000, cacheReadTokens: 0 }),
      makeTurn({ genIdx: 3, modelId: "hydrogen", modelLabel: "Hydrogen", freshInputTokens: 4_000, cacheReadTokens: 40_000 }),
      makeTurn({ genIdx: 4, modelId: "hydrogen", modelLabel: "Hydrogen", freshInputTokens: 3_000, cacheReadTokens: 44_000 }),
    ];
    const fixedTurns: GenTurnTelemetry[] = [
      makeTurn({ genIdx: 0, modelId: "neon", modelLabel: "Neon", freshInputTokens: 30_000, cacheReadTokens: 0 }),
      makeTurn({ genIdx: 1, modelId: "neon", modelLabel: "Neon", freshInputTokens: 5_000, cacheReadTokens: 30_000 }),
      makeTurn({ genIdx: 2, modelId: "neon", modelLabel: "Neon", freshInputTokens: 5_000, cacheReadTokens: 35_000 }),
      makeTurn({ genIdx: 3, modelId: "neon", modelLabel: "Neon", freshInputTokens: 4_000, cacheReadTokens: 40_000 }),
      makeTurn({ genIdx: 4, modelId: "neon", modelLabel: "Neon", freshInputTokens: 3_000, cacheReadTokens: 44_000 }),
    ];

    const sOrch = analyzeSession({ conversationId: "s1", title: "Orch", lastModifiedTime: "2026-11-29" }, orchTurns, []);
    const sFixed = analyzeSession({ conversationId: "s2", title: "Fixed", lastModifiedTime: "2026-11-29" }, fixedTurns, []);

    const cmp = compareRoutingModes("ALL", [sOrch, sFixed], 5);
    const orchBucket = cmp.summaryBuckets.find((b) => b.label.startsWith("Orchestrator"))!;
    const fixedBucket = cmp.summaryBuckets.find((b) => b.label.startsWith("Modelo Fixo"))!;

    expect(orchBucket.sessionCount).toBe(1);
    expect(orchBucket.totalColdStartSwitches).toBe(1);
    expect(orchBucket.coldStartFreshTokens).toBe(40_000);
    expect(fixedBucket.sessionCount).toBe(1);
    expect(fixedBucket.totalModelSwitches).toBe(0);
    expect(fixedBucket.weightedCacheHitRatio).toBeGreaterThan(orchBucket.weightedCacheHitRatio);
  });

  test("contabiliza isError (status 4 e exit code != 0) em toolPareto.errors e usa >= 200k em longContextTurns", () => {
    const turns: GenTurnTelemetry[] = [
      makeTurn({ genIdx: 0, stepIndices: [1, 2], freshInputTokens: 199_999, cacheReadTokens: 0 }),
      makeTurn({ genIdx: 1, stepIndices: [3, 4], freshInputTokens: 1, cacheReadTokens: 199_999 }),
      makeTurn({ genIdx: 2, stepIndices: [5, 6], freshInputTokens: 500, cacheReadTokens: 200_000 }),
    ];

    const tools: ToolStepRecord[] = [
      // Passo antes de delta positivo com status: 4 e hasError: false
      makeTool({
        stepIdx: 2,
        toolName: "read_file",
        status: 4,
        hasError: false,
        genIdxRef: 0,
      }),
      // Passo antes de delta positivo com isError: true (ex.: run_command exit != 0) e hasError: false
      makeTool({
        stepIdx: 4,
        toolName: "run_command",
        status: 3,
        hasError: false,
        isError: true,
        genIdxRef: 1,
      }),
      // Passo no último turno (fora de hotspot positivo) com isError: true
      makeTool({
        stepIdx: 6,
        toolName: "edit_file",
        status: 7,
        hasError: false,
        genIdxRef: 2,
      }),
    ];

    const res = analyzeSession(
      { conversationId: "test-err-lc", title: "Teste Regressão", lastModifiedTime: "2026-12-30" },
      turns,
      tools,
    );

    expect(res.longContextTurns).toBe(2); // 200_000 e 200_500 contam; 199_999 não conta
    expect(res.toolPareto.find((p) => p.toolName === "read_file")?.errors).toBe(1);
    expect(res.toolPareto.find((p) => p.toolName === "run_command")?.errors).toBe(1);
    expect(res.toolPareto.find((p) => p.toolName === "edit_file")?.errors).toBe(1);
  });

});