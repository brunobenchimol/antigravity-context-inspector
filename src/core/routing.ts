import type { SessionAnalysis } from "./analyzer.ts";
import { LONG_CONTEXT_THRESHOLD } from "./live-metrics.ts";

export interface RoutingBucketStats {
  label: string;
  sessionCount: number;
  totalTurns: number;
  avgTurns: number;
  avgPeakInput: number;
  totalInput: number;
  totalFreshInput: number;
  totalCacheRead: number;
  weightedCacheHitRatio: number;
  avgFreshPerTurn: number;
  totalCacheBusts: number;
  totalTtlCacheBusts: number;
  totalModelSwitches: number;
  totalColdStartSwitches: number;
  coldStartFreshTokens: number;
  coldStartShareOfFresh: number;
}

export interface RoutingComparisonReport {
  workspaceFilter: string;
  minTurns: number;
  scannedSessions: number;
  includedSessions: number;
  excludedShortSessions: number;
  summaryBuckets: RoutingBucketStats[];
  fixedModelBreakdown: RoutingBucketStats[];
  peakMatchedBuckets: RoutingBucketStats[];
}

function buildRoutingBucket(label: string, sessions: SessionAnalysis[]): RoutingBucketStats {
  const n = sessions.length;
  const totalTurns = sessions.reduce((a, s) => a + s.turnCount, 0);
  const totalInput = sessions.reduce((a, s) => a + s.totalInput, 0);
  const totalFreshInput = sessions.reduce((a, s) => a + s.totalFreshInput, 0);
  const totalCacheRead = sessions.reduce((a, s) => a + s.totalCacheRead, 0);
  const coldStartFreshTokens = sessions.reduce((a, s) => a + s.modelSwitchColdFreshTokens, 0);

  return {
    label,
    sessionCount: n,
    totalTurns,
    avgTurns: n > 0 ? Math.round(totalTurns / n) : 0,
    avgPeakInput: n > 0 ? Math.round(sessions.reduce((a, s) => a + s.peakInputTokens, 0) / n) : 0,
    totalInput,
    totalFreshInput,
    totalCacheRead,
    weightedCacheHitRatio: totalInput > 0 ? totalCacheRead / totalInput : 0,
    avgFreshPerTurn: totalTurns > 0 ? Math.round(totalFreshInput / totalTurns) : 0,
    totalCacheBusts: sessions.reduce((a, s) => a + s.cacheBustCount, 0),
    totalTtlCacheBusts: sessions.reduce((a, s) => a + s.ttlCacheBustCount, 0),
    totalModelSwitches: sessions.reduce((a, s) => a + s.modelSwitchCount, 0),
    totalColdStartSwitches: sessions.reduce((a, s) => a + s.modelSwitchColdStarts, 0),
    coldStartFreshTokens,
    coldStartShareOfFresh: totalFreshInput > 0 ? coldStartFreshTokens / totalFreshInput : 0,
  };
}

/** Compares multi-model orchestrator sessions against single-model fixed sessions. */
export function compareRoutingModes(
  workspaceFilter: string,
  allSessions: SessionAnalysis[],
  minTurns = 5,
): RoutingComparisonReport {
  const included = allSessions.filter((s) => s.turnCount >= minTurns);
  const orchestrator = included.filter((s) => s.isOrchestrator);
  const fixed = included.filter((s) => !s.isOrchestrator);

  const byFixedModel = new Map<string, SessionAnalysis[]>();
  for (const s of fixed) {
    const key = s.modelsUsed[0] ?? "unknown";
    const list = byFixedModel.get(key) ?? [];
    list.push(s);
    byFixedModel.set(key, list);
  }

  const fixedModelBreakdown = [...byFixedModel.entries()]
    .map(([model, list]) => buildRoutingBucket(model, list))
    .sort((a, b) => b.sessionCount - a.sessionCount);

  const peakMatchedBuckets: RoutingBucketStats[] = [
    buildRoutingBucket(
      "Orchestrator (< 200k pico)",
      orchestrator.filter((s) => s.peakInputTokens < LONG_CONTEXT_THRESHOLD),
    ),
    buildRoutingBucket(
      "Modelo Fixo (< 200k pico)",
      fixed.filter((s) => s.peakInputTokens < LONG_CONTEXT_THRESHOLD),
    ),
    buildRoutingBucket(
      "Orchestrator (≥ 200k pico)",
      orchestrator.filter((s) => s.peakInputTokens >= LONG_CONTEXT_THRESHOLD),
    ),
    buildRoutingBucket(
      "Modelo Fixo (≥ 200k pico)",
      fixed.filter((s) => s.peakInputTokens >= LONG_CONTEXT_THRESHOLD),
    ),
  ].filter((b) => b.sessionCount > 0);

  return {
    workspaceFilter,
    minTurns,
    scannedSessions: allSessions.length,
    includedSessions: included.length,
    excludedShortSessions: allSessions.length - included.length,
    summaryBuckets: [
      buildRoutingBucket("Orchestrator (Multi-Modelo)", orchestrator),
      buildRoutingBucket("Modelo Fixo (Único)", fixed),
    ],
    fixedModelBreakdown,
    peakMatchedBuckets,
  };
}
