import type { SessionAnalysis } from "./analyzer.ts";
import {
  addWalkBucket,
  apportionIntegers,
  attributeSnapshotMessages,
  normalizeReadPath,
  reconstructDynamicFromSteps,
  type ContextStepRef,
  type DynamicCategoryName,
  type DynamicWalkState,
  type ReadPathAcc,
} from "./context-attribution.ts";
import { parseGenSnapshot } from "./g-snapshot.ts";
import { DEFAULT_CONTEXT_LIMIT } from "./live-metrics.ts";

export { normalizeReadPath, type ContextStepRef, type DynamicCategoryName };

export type BreakdownSource = "snapshot" | "steps-fallback";

export interface FixedCategoryItem {
  id: number;
  name: string;
  tokens: number;
  shareOfContext: number;
  itemsCount: number;
}

export interface DynamicCategoryItem {
  category: DynamicCategoryName;
  tokens: number;
  shareOfContext: number;
  count: number;
  rawTokens: number;
}

export interface DuplicateFileItem {
  path: string;
  reads: number;
  duplicateReads: number;
  duplicateTokens: number;
}

export interface ContextHeadroom {
  contextLimit: number;
  to200kTokens: number;
  toContextLimitTokens: number;
  over200k: boolean;
}

export interface ContextBreakdownInput {
  analysis: SessionAnalysis;
  lastGenBlob: Uint8Array | null | undefined;
  steps: ContextStepRef[];
  genIdx?: number | null;
  contextLimitTokens?: number;
}

export interface ContextBreakdown {
  conversationId: string;
  source: BreakdownSource;
  genIdx: number | null;
  currentContextTokens: number;
  calibrationRatio: number;
  fixedOverheadTotal: number;
  fixedOverhead: FixedCategoryItem[];
  dynamicTotal: number;
  dynamicCategories: DynamicCategoryItem[];
  topDuplicateFiles: DuplicateFileItem[];
  headroom: ContextHeadroom;
}

const LONG_CONTEXT_LIMIT = 200_000;

function sortDynamicCategories(items: DynamicCategoryItem[]): DynamicCategoryItem[] {
  const rankTail = (c: DynamicCategoryName): number => {
    if (c === "Protocol & Signatures") return 1;
    if (c === "Residual / Unattributed") return 2;
    return 0;
  };
  return [...items].sort((a, b) => {
    const tailDiff = rankTail(a.category) - rankTail(b.category);
    if (tailDiff !== 0) return tailDiff;
    return b.tokens - a.tokens;
  });
}

function buildTopDuplicates(
  seenReads: Map<string, ReadPathAcc>,
  calibrationRatio: number,
): DuplicateFileItem[] {
  const list: DuplicateFileItem[] = [];
  for (const acc of seenReads.values()) {
    if (acc.duplicateReads <= 0) continue;
    list.push({
      path: acc.displayPath,
      reads: acc.reads,
      duplicateReads: acc.duplicateReads,
      duplicateTokens: Math.round(acc.rawDuplicateTokens * calibrationRatio),
    });
  }
  return list
    .sort((a, b) => b.duplicateTokens - a.duplicateTokens || b.duplicateReads - a.duplicateReads)
    .slice(0, 5);
}

function resolveLastValidTokens(analysis: SessionAnalysis): { tokens: number; genIdx: number | null } {
  for (let i = analysis.turns.length - 1; i >= 0; i--) {
    const t = analysis.turns[i]!;
    if (t.totalInputTokens > 0) return { tokens: t.totalInputTokens, genIdx: t.genIdx };
  }
  const last = analysis.turns[analysis.turns.length - 1];
  return {
    tokens: last?.totalInputTokens ?? analysis.turn0EstimatedContext ?? 0,
    genIdx: last?.genIdx ?? null,
  };
}

function buildHeadroom(currentContextTokens: number, contextLimit: number): ContextHeadroom {
  return {
    contextLimit,
    to200kTokens: LONG_CONTEXT_LIMIT - currentContextTokens,
    toContextLimitTokens: contextLimit - currentContextTokens,
    over200k: currentContextTokens >= LONG_CONTEXT_LIMIT,
  };
}

/**
 * Seleciona o blob mais recente de `gen_metadata` com conteúdo válido (preferindo o último não vazio).
 */
export function selectLatestSnapshotBlob(
  genRows: Array<{ idx: number; data: Uint8Array }>,
): { idx: number; data: Uint8Array } | null {
  for (let i = genRows.length - 1; i >= 0; i--) {
    const row = genRows[i]!;
    if (row.data && row.data.length > 0) {
      const snap = parseGenSnapshot(row.data);
      if (snap.hasSnapshotData || snap.totalInputTokens > 0) {
        return row;
      }
    }
  }
  const last = genRows[genRows.length - 1];
  return last && last.data.length > 0 ? last : null;
}

function buildSnapshotBreakdown(
  analysis: SessionAnalysis,
  snapshot: ReturnType<typeof parseGenSnapshot>,
  steps: ContextStepRef[],
  genIdx: number | null,
  contextLimit: number,
  lastTurnTokens: number,
): ContextBreakdown {
  const fixedRaw = snapshot.ctxCategories
    .filter((c) => c.name.toLowerCase() !== "chat messages")
    .sort((a, b) => b.tokens - a.tokens);

  let walkState: DynamicWalkState;
  if (snapshot.messages.length > 0) {
    walkState = attributeSnapshotMessages(snapshot.messages, steps);
  } else {
    walkState = reconstructDynamicFromSteps(steps);
    const chatCat = snapshot.ctxCategories.find((c) => c.name.toLowerCase() === "chat messages");
    const reconstructedSum = [...walkState.buckets.values()].reduce((a, b) => a + b.rawTokens, 0);
    if (chatCat && chatCat.tokens > reconstructedSum) {
      addWalkBucket(walkState, "Residual / Unattributed", chatCat.tokens - reconstructedSum, 0);
    }
  }

  const dynamicRawEntries = [...walkState.buckets.entries()];
  const rawTotal =
    fixedRaw.reduce((a, b) => a + b.tokens, 0) +
    dynamicRawEntries.reduce((a, [, v]) => a + v.rawTokens, 0);

  const currentContextTokens =
    snapshot.totalInputTokens > 0
      ? snapshot.totalInputTokens
      : lastTurnTokens > 0
        ? lastTurnTokens
        : snapshot.estimatedContextTokens > 0
          ? snapshot.estimatedContextTokens
          : rawTotal;

  const calibrationRatio = rawTotal > 0 ? currentContextTokens / rawTotal : 1;

  if (rawTotal === 0 && currentContextTokens > 0) {
    dynamicRawEntries.push(["Residual / Unattributed", { rawTokens: currentContextTokens, count: 0 }]);
  }

  const allWeights = [
    ...fixedRaw.map((c) => c.tokens),
    ...dynamicRawEntries.map(([, v]) => v.rawTokens),
  ];
  const apportioned = apportionIntegers(allWeights, currentContextTokens);

  const fixedOverhead: FixedCategoryItem[] = fixedRaw.map((c, idx) => {
    const tokens = apportioned[idx] ?? 0;
    return {
      id: c.id,
      name: c.name,
      tokens,
      shareOfContext: currentContextTokens > 0 ? tokens / currentContextTokens : 0,
      itemsCount: c.itemsCount,
    };
  });

  const dynamicCategories: DynamicCategoryItem[] = dynamicRawEntries
    .map(([category, acc], idx) => {
      const tokens = apportioned[fixedRaw.length + idx] ?? 0;
      return {
        category,
        tokens,
        shareOfContext: currentContextTokens > 0 ? tokens / currentContextTokens : 0,
        count: acc.count,
        rawTokens: acc.rawTokens,
      };
    })
    .filter((d) => d.tokens > 0 || d.rawTokens > 0);

  const fixedOverheadTotal = fixedOverhead.reduce((a, b) => a + b.tokens, 0);
  const dynamicTotal = dynamicCategories.reduce((a, b) => a + b.tokens, 0);

  return {
    conversationId: analysis.conversationId,
    source: "snapshot",
    genIdx,
    currentContextTokens,
    calibrationRatio,
    fixedOverheadTotal,
    fixedOverhead: fixedOverhead.sort((a, b) => b.tokens - a.tokens),
    dynamicTotal,
    dynamicCategories: sortDynamicCategories(dynamicCategories),
    topDuplicateFiles: buildTopDuplicates(walkState.seenReads, calibrationRatio),
    headroom: buildHeadroom(currentContextTokens, contextLimit),
  };
}

function buildStepsFallbackBreakdown(
  analysis: SessionAnalysis,
  steps: ContextStepRef[],
  genIdx: number | null,
  contextLimit: number,
  lastTurnTokens: number,
): ContextBreakdown {
  let lastCompactionIdx = -1;
  for (let i = analysis.turns.length - 1; i >= 0; i--) {
    if (analysis.turns[i]!.event === "COMPACTION") {
      lastCompactionIdx = i;
      break;
    }
  }

  let activeSteps = steps;
  let baselineTokens = analysis.turn0FreshInput > 0 ? analysis.turn0FreshInput : analysis.turn0EstimatedContext;
  let baselineLabel = "Turn 0 Fresh Input Baseline";

  if (lastCompactionIdx >= 0) {
    baselineTokens = analysis.turns[lastCompactionIdx]!.totalInputTokens;
    baselineLabel = "Post-Compaction Baseline";
    let maxPreCompactionStep = -1;
    for (let i = 0; i <= lastCompactionIdx; i++) {
      for (const t of analysis.turns[i]!.precedingTools) {
        if (t.stepIdx > maxPreCompactionStep) maxPreCompactionStep = t.stepIdx;
      }
    }
    activeSteps = steps.filter((s) => s.stepIdx > maxPreCompactionStep);
  }

  const walkState = reconstructDynamicFromSteps(activeSteps);
  const dynamicEntries = [...walkState.buckets.entries()];
  const reconstructedSum = dynamicEntries.reduce((a, [, v]) => a + v.rawTokens, 0);
  const currentContextTokens = lastTurnTokens > 0 ? lastTurnTokens : baselineTokens + reconstructedSum;

  const effectiveBaseline = Math.min(baselineTokens, currentContextTokens);
  const availableDynamic = Math.max(0, currentContextTokens - effectiveBaseline);

  let dynamicTokensList: number[];
  let residualTokens: number;
  let calibrationRatio = 1;

  if (reconstructedSum <= availableDynamic) {
    dynamicTokensList = dynamicEntries.map(([, v]) => v.rawTokens);
    residualTokens = availableDynamic - reconstructedSum;
  } else {
    dynamicTokensList = apportionIntegers(dynamicEntries.map(([, v]) => v.rawTokens), availableDynamic);
    residualTokens = 0;
    calibrationRatio = reconstructedSum > 0 ? availableDynamic / reconstructedSum : 1;
  }

  const fixedOverhead: FixedCategoryItem[] =
    effectiveBaseline > 0
      ? [
          {
            id: 0,
            name: baselineLabel,
            tokens: effectiveBaseline,
            shareOfContext: currentContextTokens > 0 ? effectiveBaseline / currentContextTokens : 0,
            itemsCount: 1,
          },
        ]
      : [];

  const dynamicCategories: DynamicCategoryItem[] = dynamicEntries.map(([category, acc], idx) => {
    const tokens = dynamicTokensList[idx] ?? 0;
    return {
      category,
      tokens,
      shareOfContext: currentContextTokens > 0 ? tokens / currentContextTokens : 0,
      count: acc.count,
      rawTokens: acc.rawTokens,
    };
  });

  dynamicCategories.push({
    category: "Residual / Unattributed",
    tokens: residualTokens,
    shareOfContext: currentContextTokens > 0 ? residualTokens / currentContextTokens : 0,
    count: 0,
    rawTokens: residualTokens,
  });

  const fixedOverheadTotal = fixedOverhead.reduce((a, b) => a + b.tokens, 0);
  const dynamicTotal = dynamicCategories.reduce((a, b) => a + b.tokens, 0);

  return {
    conversationId: analysis.conversationId,
    source: "steps-fallback",
    genIdx,
    currentContextTokens,
    calibrationRatio,
    fixedOverheadTotal,
    fixedOverhead,
    dynamicTotal,
    dynamicCategories: sortDynamicCategories(dynamicCategories),
    topDuplicateFiles: buildTopDuplicates(walkState.seenReads, calibrationRatio),
    headroom: buildHeadroom(currentContextTokens, contextLimit),
  };
}

/**
 * Analisa sob demanda a composição da janela de contexto ativa (`snapshot` quando `gN`
 * possui `ctxInner.f3`/`inner.f2`, ou `steps-fallback` caso contrário).
 */
export function analyzeContextBreakdown(input: ContextBreakdownInput): ContextBreakdown {
  const { analysis, lastGenBlob, steps } = input;
  const snapshot = parseGenSnapshot(lastGenBlob);
  const lastTurn = resolveLastValidTokens(analysis);
  const genIdx = input.genIdx ?? lastTurn.genIdx;
  const contextLimit =
    snapshot.contextLimitTokens > 0
      ? snapshot.contextLimitTokens
      : input.contextLimitTokens && input.contextLimitTokens > 0
        ? input.contextLimitTokens
        : DEFAULT_CONTEXT_LIMIT;

  if (snapshot.hasSnapshotData) {
    return buildSnapshotBreakdown(analysis, snapshot, steps, genIdx, contextLimit, lastTurn.tokens);
  }
  return buildStepsFallbackBreakdown(analysis, steps, genIdx, contextLimit, lastTurn.tokens);
}
