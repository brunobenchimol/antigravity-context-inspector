import type { GenTurnTelemetry } from "./gen-metadata.ts";
import type { ToolStepRecord } from "./steps.ts";

export type TurnEvent =
  | "NORMAL"
  | "CACHE_BUST"
  | "CACHE_BUST_TTL"
  | "COMPACTION"
  | "MODEL_SWITCH";

export interface TurnAnalysis {
  genIdx: number;
  modelLabel: string;
  freshInputTokens: number;
  cacheReadTokens: number;
  totalInputTokens: number;
  deltaInputTokens: number;
  totalOutputTokens: number;
  thinkingTokens: number;
  replyTokens: number;
  latencyMs: number;
  ttftMs: number;
  gapFromPrevMs: number | null;
  event: TurnEvent;
  precedingTools: ToolStepRecord[];
  isColdStartSwitch: boolean;
}

export interface ToolParetoItem {
  toolName: string;
  calls: number;
  errors: number;
  totalResultBytes: number;
  totalArgsBytes: number;
  attributedDeltaTokens: number;
  quadraticTokenCost: number;
}

export interface InjectionHotspot {
  stepIdx: number;
  genIdx: number;
  toolName: string;
  target: string;
  resultBytes: number;
  attributedDeltaTokens: number;
  remainingTurns: number;
  quadraticTokenCost: number;
  spilledToDisk: boolean;
}

export interface SessionAnalysis {
  conversationId: string;
  title: string;
  lastModifiedTime: string;
  turnCount: number;
  turn0FreshInput: number;
  turn0EstimatedContext: number;
  turn0OverheadGap: number;
  peakInputTokens: number;
  totalFreshInput: number;
  totalCacheRead: number;
  totalInput: number;
  totalOutput: number;
  totalThinking: number;
  cacheHitRatio: number;
  cacheBustCount: number;
  ttlCacheBustCount: number;
  compactionCount: number;
  longContextTurns: number;
  turns: TurnAnalysis[];
  toolPareto: ToolParetoItem[];
  topInjections: InjectionHotspot[];
  modelsUsed: string[];
  isOrchestrator: boolean;
  modelSwitchCount: number;
  modelSwitchColdStarts: number;
  modelSwitchColdFreshTokens: number;
}

export interface AggregateReport {
  workspaceFilter: string;
  sessionCount: number;
  totalTurns: number;
  totalInput: number;
  totalFreshInput: number;
  totalCacheRead: number;
  totalOutput: number;
  avgTurn0FreshInput: number;
  avgPeakInput: number;
  weightedCacheHitRatio: number;
  totalCacheBusts: number;
  totalTtlCacheBusts: number;
  totalCompactions: number;
  totalLongContextTurns: number;
  sessions: SessionAnalysis[];
  globalToolPareto: ToolParetoItem[];
  globalTopInjections: Array<InjectionHotspot & { conversationId: string; sessionTitle: string }>;
}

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

const COMPACTION_DROP_THRESHOLD = 5_000;
const LONG_CONTEXT_THRESHOLD = 200_000;
const CACHE_TTL_MS = 300_000; // 5 minutos

function findTurnTimestampRange(tools: ToolStepRecord[]): { min: number | null; max: number | null } {
  let min: number | null = null;
  let max: number | null = null;
  for (const t of tools) {
    const start = t.createdAtMs;
    const end = t.completedAtMs ?? t.createdAtMs;
    if (start !== null && (min === null || start < min)) min = start;
    if (end !== null && (max === null || end > max)) max = end;
  }
  return { min, max };
}

function classifyTurnEvent(
  prev: GenTurnTelemetry,
  curr: GenTurnTelemetry,
  gapMs: number | null,
): TurnEvent {
  if (prev.modelId !== curr.modelId && prev.modelId !== "unknown" && curr.modelId !== "unknown") {
    return "MODEL_SWITCH";
  }

  const drop = prev.totalInputTokens - curr.totalInputTokens;
  if (drop >= COMPACTION_DROP_THRESHOLD) {
    return "COMPACTION";
  }

  // Cache bust: queda significativa em cacheRead com freshInput absorvendo grande parte do contexto anterior
  const expectedCache = prev.totalInputTokens;
  if (
    expectedCache >= 10_000 &&
    curr.cacheReadTokens < expectedCache * 0.6 &&
    curr.freshInputTokens > expectedCache * 0.4
  ) {
    return gapMs !== null && gapMs >= CACHE_TTL_MS ? "CACHE_BUST_TTL" : "CACHE_BUST";
  }

  return "NORMAL";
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

export function analyzeSession(
  meta: { conversationId: string; title: string; lastModifiedTime: string },
  genTurns: GenTurnTelemetry[],
  toolSteps: ToolStepRecord[],
): SessionAnalysis {
  const stepsByIdx = new Map<number, ToolStepRecord>();
  for (const s of toolSteps) stepsByIdx.set(s.stepIdx, s);

  const turns: TurnAnalysis[] = [];
  let prevLastTs: number | null = null;

  for (let i = 0; i < genTurns.length; i++) {
    const curr = genTurns[i]!;
    const prev = i > 0 ? genTurns[i - 1]! : null;

    // Ferramentas que alimentaram o turno atual: executadas no turno anterior ou entre prev e curr
    const precedingTools: ToolStepRecord[] = [];
    if (prev) {
      const prevMin = prev.stepIndices[0] ?? -1;
      const currMin = curr.stepIndices[0] ?? Number.MAX_SAFE_INTEGER;
      for (const s of toolSteps) {
        if (s.genIdxRef === prev.genIdx || (prevMin >= 0 && s.stepIdx >= prevMin && s.stepIdx < currMin)) {
          precedingTools.push(s);
        }
      }
    }

    const currTools = curr.stepIndices
      .map((idx) => stepsByIdx.get(idx))
      .filter((x): x is ToolStepRecord => x !== undefined);

    const currRange = findTurnTimestampRange(currTools);
    const gapFromPrevMs =
      prevLastTs !== null && currRange.min !== null ? Math.max(0, currRange.min - prevLastTs) : null;
    if (currRange.max !== null) prevLastTs = currRange.max;

    const event: TurnEvent = prev ? classifyTurnEvent(prev, curr, gapFromPrevMs) : "NORMAL";

    const isColdStartSwitch =
      event === "MODEL_SWITCH" &&
      prev !== null &&
      prev.totalInputTokens >= 10_000 &&
      curr.cacheReadTokens < prev.totalInputTokens * 0.6 &&
      curr.freshInputTokens > prev.totalInputTokens * 0.4;

    const deltaInputTokens = prev ? curr.totalInputTokens - prev.totalInputTokens : curr.totalInputTokens;

    turns.push({
      genIdx: curr.genIdx,
      modelLabel: curr.modelLabel,
      freshInputTokens: curr.freshInputTokens,
      cacheReadTokens: curr.cacheReadTokens,
      totalInputTokens: curr.totalInputTokens,
      deltaInputTokens,
      totalOutputTokens: curr.totalOutputTokens,
      thinkingTokens: curr.thinkingTokens,
      replyTokens: curr.replyTokens,
      latencyMs: curr.latencyMs,
      ttftMs: curr.ttftMs,
      gapFromPrevMs,
      event,
      precedingTools,
      isColdStartSwitch,
    });
  }

  // Calcular próxima compactação por turno para medir turnos restantes (AUC)
  const nextCompactionIdx: number[] = new Array(turns.length).fill(turns.length);
  let lastCompaction = turns.length;
  for (let i = turns.length - 1; i >= 0; i--) {
    nextCompactionIdx[i] = lastCompaction;
    if (turns[i]!.event === "COMPACTION") {
      lastCompaction = i;
    }
  }

  const paretoMap = new Map<string, ToolParetoItem>();
  const hotspots: InjectionHotspot[] = [];

  for (let i = 1; i < turns.length; i++) {
    const t = turns[i]!;
    if (t.event === "COMPACTION" || t.deltaInputTokens <= 0 || t.precedingTools.length === 0) {
      continue;
    }

    const remainingTurns = Math.max(1, (nextCompactionIdx[i] ?? turns.length) - i);
    const totalWeight = t.precedingTools.reduce(
      (acc, s) => acc + Math.max(1, s.resultBytes + s.argsBytes),
      0,
    );

    for (const s of t.precedingTools) {
      const weight = Math.max(1, s.resultBytes + s.argsBytes);
      const attributedDelta = Math.round((t.deltaInputTokens * weight) / totalWeight);
      const quadraticCost = attributedDelta * remainingTurns;

      const entry = paretoMap.get(s.toolName) ?? {
        toolName: s.toolName,
        calls: 0,
        errors: 0,
        totalResultBytes: 0,
        totalArgsBytes: 0,
        attributedDeltaTokens: 0,
        quadraticTokenCost: 0,
      };
      entry.calls += 1;
      if (s.hasError) entry.errors += 1;
      entry.totalResultBytes += s.resultBytes;
      entry.totalArgsBytes += s.argsBytes;
      entry.attributedDeltaTokens += attributedDelta;
      entry.quadraticTokenCost += quadraticCost;
      paretoMap.set(s.toolName, entry);

      hotspots.push({
        stepIdx: s.stepIdx,
        genIdx: t.genIdx,
        toolName: s.toolName,
        target: s.target,
        resultBytes: s.resultBytes,
        attributedDeltaTokens: attributedDelta,
        remainingTurns,
        quadraticTokenCost: quadraticCost,
        spilledToDisk: s.spilledToDisk,
      });
    }
  }

  // Contabilizar ferramentas que não caíram em delta positivo (ex.: último turno)
  const countedSteps = new Set(hotspots.map((h) => h.stepIdx));
  for (const s of toolSteps) {
    if (countedSteps.has(s.stepIdx)) continue;
    const entry = paretoMap.get(s.toolName) ?? {
      toolName: s.toolName,
      calls: 0,
      errors: 0,
      totalResultBytes: 0,
      totalArgsBytes: 0,
      attributedDeltaTokens: 0,
      quadraticTokenCost: 0,
    };
    entry.calls += 1;
    if (s.hasError) entry.errors += 1;
    entry.totalResultBytes += s.resultBytes;
    entry.totalArgsBytes += s.argsBytes;
    paretoMap.set(s.toolName, entry);
  }

  const first = genTurns[0];
  const turn0FreshInput = first?.freshInputTokens ?? 0;
  const turn0EstimatedContext = first?.estimatedContextTokens ?? 0;
  const totalFreshInput = turns.reduce((a, b) => a + b.freshInputTokens, 0);
  const totalCacheRead = turns.reduce((a, b) => a + b.cacheReadTokens, 0);
  const totalInput = totalFreshInput + totalCacheRead;
  const totalOutput = turns.reduce((a, b) => a + b.totalOutputTokens, 0);
  const totalThinking = turns.reduce((a, b) => a + b.thinkingTokens, 0);
  const peakInputTokens = turns.reduce((m, t) => Math.max(m, t.totalInputTokens), 0);
  const uniqueModelIds = new Set(
    genTurns.map((t) => t.modelId).filter((m) => m && m !== "unknown"),
  );
  const modelsUsed = [
    ...new Set(genTurns.map((t) => t.modelLabel).filter((m) => m && m !== "unknown")),
  ];
  const coldSwitchTurns = turns.filter((t) => t.isColdStartSwitch);

  return {
    conversationId: meta.conversationId,
    title: meta.title,
    lastModifiedTime: meta.lastModifiedTime,
    turnCount: turns.length,
    turn0FreshInput,
    turn0EstimatedContext,
    turn0OverheadGap: turn0FreshInput - turn0EstimatedContext,
    peakInputTokens,
    totalFreshInput,
    totalCacheRead,
    totalInput,
    totalOutput,
    totalThinking,
    cacheHitRatio: totalInput > 0 ? totalCacheRead / totalInput : 0,
    cacheBustCount: turns.filter((t) => t.event === "CACHE_BUST" || t.event === "CACHE_BUST_TTL").length,
    ttlCacheBustCount: turns.filter((t) => t.event === "CACHE_BUST_TTL").length,
    compactionCount: turns.filter((t) => t.event === "COMPACTION").length,
    longContextTurns: turns.filter((t) => t.totalInputTokens > LONG_CONTEXT_THRESHOLD).length,
    turns,
    toolPareto: [...paretoMap.values()].sort((a, b) => b.quadraticTokenCost - a.quadraticTokenCost),
    topInjections: hotspots.sort((a, b) => b.quadraticTokenCost - a.quadraticTokenCost).slice(0, 15),
    modelsUsed,
    isOrchestrator: uniqueModelIds.size > 1,
    modelSwitchCount: turns.filter((t) => t.event === "MODEL_SWITCH").length,
    modelSwitchColdStarts: coldSwitchTurns.length,
    modelSwitchColdFreshTokens: coldSwitchTurns.reduce((a, t) => a + t.freshInputTokens, 0),
  };
}

export function aggregateSessions(workspaceFilter: string, sessions: SessionAnalysis[]): AggregateReport {
  const paretoMap = new Map<string, ToolParetoItem>();
  const allHotspots: Array<InjectionHotspot & { conversationId: string; sessionTitle: string }> = [];

  for (const s of sessions) {
    for (const p of s.toolPareto) {
      const acc = paretoMap.get(p.toolName) ?? {
        toolName: p.toolName,
        calls: 0,
        errors: 0,
        totalResultBytes: 0,
        totalArgsBytes: 0,
        attributedDeltaTokens: 0,
        quadraticTokenCost: 0,
      };
      acc.calls += p.calls;
      acc.errors += p.errors;
      acc.totalResultBytes += p.totalResultBytes;
      acc.totalArgsBytes += p.totalArgsBytes;
      acc.attributedDeltaTokens += p.attributedDeltaTokens;
      acc.quadraticTokenCost += p.quadraticTokenCost;
      paretoMap.set(p.toolName, acc);
    }

    for (const h of s.topInjections) {
      allHotspots.push({ ...h, conversationId: s.conversationId, sessionTitle: s.title });
    }
  }

  const n = Math.max(1, sessions.length);
  const totalInput = sessions.reduce((a, s) => a + s.totalInput, 0);
  const totalFreshInput = sessions.reduce((a, s) => a + s.totalFreshInput, 0);
  const totalCacheRead = sessions.reduce((a, s) => a + s.totalCacheRead, 0);

  return {
    workspaceFilter,
    sessionCount: sessions.length,
    totalTurns: sessions.reduce((a, s) => a + s.turnCount, 0),
    totalInput,
    totalFreshInput,
    totalCacheRead,
    totalOutput: sessions.reduce((a, s) => a + s.totalOutput, 0),
    avgTurn0FreshInput: Math.round(sessions.reduce((a, s) => a + s.turn0FreshInput, 0) / n),
    avgPeakInput: Math.round(sessions.reduce((a, s) => a + s.peakInputTokens, 0) / n),
    weightedCacheHitRatio: totalInput > 0 ? totalCacheRead / totalInput : 0,
    totalCacheBusts: sessions.reduce((a, s) => a + s.cacheBustCount, 0),
    totalTtlCacheBusts: sessions.reduce((a, s) => a + s.ttlCacheBustCount, 0),
    totalCompactions: sessions.reduce((a, s) => a + s.compactionCount, 0),
    totalLongContextTurns: sessions.reduce((a, s) => a + s.longContextTurns, 0),
    sessions,
    globalToolPareto: [...paretoMap.values()].sort((a, b) => b.quadraticTokenCost - a.quadraticTokenCost),
    globalTopInjections: allHotspots
      .sort((a, b) => b.quadraticTokenCost - a.quadraticTokenCost)
      .slice(0, 15),
  };
}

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