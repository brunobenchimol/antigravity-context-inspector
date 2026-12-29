import type { SessionAnalysis } from "./analyzer.ts";
import type { BreakdownSource, ContextBreakdown, DuplicateFileItem } from "./context-breakdown.ts";

export const DEFAULT_BASELINE_T0 = 19_822;

export interface StepAttribution {
  turnIndex: number | null;
  deltaTokens: number;
  auc: number;
}

export interface ReadBreakdownSummary {
  mode: BreakdownSource;
  currentContextTokens: number;
  uniqueReadsCount: number;
  uniqueReadsTokens: number;
  uniqueShareOfContext: number;
  paginatedReadsCount: number;
  paginatedReadsTokens: number;
  paginatedShareOfContext: number;
  duplicateReadsCount: number;
  duplicateReadsTokens: number;
  duplicateShareOfContext: number;
  duplicateSharePct: number;
  topDuplicateFiles: DuplicateFileItem[];
}

export function buildStepAttributionMap(analysis: SessionAnalysis): Map<number, StepAttribution> {
  const map = new Map<number, StepAttribution>();
  const turns = analysis.turns;

  const nextCompactionIdx: number[] = new Array(turns.length).fill(turns.length);
  let lastCompaction = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    nextCompactionIdx[i] = lastCompaction;
    if (turns[i]!.event === "COMPACTION") {
      lastCompaction = i;
    }
  }

  for (let i = 1; i < turns.length; i++) {
    const t = turns[i]!;
    if (t.precedingTools.length === 0) continue;

    const canAttribute = t.event !== "COMPACTION" && t.deltaInputTokens > 0;
    const remainingTurns = Math.max(1, (nextCompactionIdx[i] ?? turns.length) - i);
    const totalWeight = canAttribute
      ? t.precedingTools.reduce((acc, s) => acc + Math.max(1, s.resultBytes + s.argsBytes), 0)
      : 0;

    for (const s of t.precedingTools) {
      let deltaTokens = 0;
      let auc = 0;
      if (canAttribute && totalWeight > 0) {
        const weight = Math.max(1, s.resultBytes + s.argsBytes);
        deltaTokens = Math.round((t.deltaInputTokens * weight) / totalWeight);
        auc = deltaTokens * remainingTurns;
      }
      map.set(s.stepIdx, { turnIndex: i, deltaTokens, auc });
    }
  }

  return map;
}

export function computeIdleSplit(
  analysis: SessionAnalysis,
  baselineT0: number,
  mcpCalls: number,
): { idleFreshEst: number; idleCacheEst: number } {
  if (mcpCalls > 0) return { idleFreshEst: 0, idleCacheEst: 0 };
  const idleT0 = Math.max(0, analysis.turn0FreshInput - baselineT0);
  if (idleT0 === 0 || analysis.turns.length === 0) return { idleFreshEst: 0, idleCacheEst: 0 };

  let freshTurns = 1; // Turn 0 is always fresh input
  let cacheTurns = 0;
  for (let i = 1; i < analysis.turns.length; i++) {
    const t = analysis.turns[i]!;
    const isFreshRehydration =
      t.event === "CACHE_BUST" ||
      t.event === "CACHE_BUST_IDLE" ||
      t.isColdStartSwitch ||
      (t.cacheReadTokens === 0 && t.freshInputTokens > 0);
    if (isFreshRehydration) {
      freshTurns += 1;
    } else {
      cacheTurns += 1;
    }
  }
  return {
    idleFreshEst: idleT0 * freshTurns,
    idleCacheEst: idleT0 * cacheTurns,
  };
}

export function extractReadBreakdownSummary(breakdown: ContextBreakdown): ReadBreakdownSummary {
  const uniqueCat = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Unique)");
  const paginatedCat = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Paginated)");
  const dupCat = breakdown.dynamicCategories.find((c) => c.category === "File Reads (Duplicate)");
  const currentContextTokens = breakdown.currentContextTokens;
  const uniqueReadsCount = uniqueCat?.count ?? 0;
  const uniqueReadsTokens = uniqueCat?.tokens ?? 0;
  const paginatedReadsCount = paginatedCat?.count ?? 0;
  const paginatedReadsTokens = paginatedCat?.tokens ?? 0;
  const duplicateReadsCount = dupCat?.count ?? 0;
  const duplicateReadsTokens = dupCat?.tokens ?? 0;
  const uniqueShareOfContext =
    uniqueCat?.shareOfContext ?? (currentContextTokens > 0 ? uniqueReadsTokens / currentContextTokens : 0);
  const paginatedShareOfContext =
    paginatedCat?.shareOfContext ?? (currentContextTokens > 0 ? paginatedReadsTokens / currentContextTokens : 0);
  const duplicateShareOfContext =
    dupCat?.shareOfContext ?? (currentContextTokens > 0 ? duplicateReadsTokens / currentContextTokens : 0);

  return {
    mode: breakdown.source,
    currentContextTokens,
    uniqueReadsCount,
    uniqueReadsTokens,
    uniqueShareOfContext,
    paginatedReadsCount,
    paginatedReadsTokens,
    paginatedShareOfContext,
    duplicateReadsCount,
    duplicateReadsTokens,
    duplicateShareOfContext,
    duplicateSharePct: duplicateShareOfContext * 100,
    topDuplicateFiles: breakdown.topDuplicateFiles.slice(0, 5),
  };
}
