import type { SessionSummary } from "../storage/driver.ts";
import type { SessionAnalysis } from "./analyzer.ts";
import {
  assignWorkspaceDisplayLabels,
  buildWorkspaceDescriptor,
  classifySessionProfile,
  extractStepFilePath,
  isTransientArtifact,
  normalizeCommandLine,
  READ_TOOL_NAMES,
  toWorkspaceRelativePath,
  WRITE_TOOL_NAMES,
} from "./mine-normalize.ts";
import type {
  CoEditedPairRow,
  CommandChainRow,
  CommandStatRow,
  EarlyReadFileRow,
  EarlyWorkspaceProbeRow,
  IdleTaxMatrixRow,
  MineAccumulators,
  MineOptions,
  MineReport,
  MineSessionInput,
} from "./mine-types.ts";

export * from "./mine-types.ts";

interface StepAttribution {
  turnIndex: number | null;
  deltaTokens: number;
  auc: number;
}

function buildStepAttributionMap(analysis: SessionAnalysis): Map<number, StepAttribution> {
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

function medianInt(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function percentile10Int(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.floor(0.1 * (sorted.length - 1)));
  return sorted[idx]!;
}

function computeIdleSplit(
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
      t.event === "CACHE_BUST_TTL" ||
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

function matchesWorkspaceFilter(summary: SessionSummary, filter: string): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle || needle === "all") return true;
  if (needle === "no_workspace") return summary.workspaceUris.length === 0;
  const desc = buildWorkspaceDescriptor(summary.workspaceUris);
  return (
    desc.key.includes(needle) ||
    desc.baseLabel.toLowerCase().includes(needle) ||
    summary.workspaceUris.some((u) => u.toLowerCase().includes(needle))
  );
}

function resolveBaselineT0(
  valid: MineSessionInput[],
  allCandidates: MineSessionInput[],
  minTurns: number,
  override?: number,
): { value: number; origin: string } {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) {
    return { value: Math.round(override), origin: "flag (--baseline-t0)" };
  }

  const noWsPool = allCandidates.filter(
    (item) =>
      !item.summary.parentConversationId &&
      item.summary.workspaceUris.length === 0 &&
      item.analysis.turnCount >= minTurns &&
      item.analysis.turn0FreshInput > 0,
  );
  if (noWsPool.length > 0) {
    const med = medianInt(noWsPool.map((item) => item.analysis.turn0FreshInput));
    return { value: med, origin: `mediana NO_WORKSPACE (N=${noWsPool.length})` };
  }

  const validT0 = valid
    .map((item) => item.analysis.turn0FreshInput)
    .filter((v) => v > 0);
  const p10 = percentile10Int(validT0);
  return { value: p10, origin: `P10 sessões válidas (N=${validT0.length})` };
}

function createAccumulators(): MineAccumulators {
  return { matrix: new Map(), cmd: new Map(), chain: new Map(), wsSessionCounts: new Map(), pair: new Map(), earlyWs: new Map(), earlyFile: new Map() };
}

function recordChain(acc: MineAccumulators["chain"], convId: string, kind: "bigram" | "trigram", chain: string): void {
  const k = `${kind === "bigram" ? 2 : 3}\0${chain}`;
  const ch = acc.get(k) ?? { chain, kind, sessions: new Set<string>(), occurrences: 0 };
  ch.sessions.add(convId);
  ch.occurrences += 1;
  acc.set(k, ch);
}

function recordChainsAndPairs(
  acc: MineAccumulators, convId: string, wsKey: string, wsLabel: string,
  turnCount: number, collapsedCmds: string[], editedCounts: Map<string, number>,
): void {
  for (let i = 0; i + 1 < collapsedCmds.length; i++) {
    recordChain(acc.chain, convId, "bigram", `${collapsedCmds[i]!} → ${collapsedCmds[i + 1]!}`);
  }
  for (let i = 0; i + 2 < collapsedCmds.length; i++) {
    recordChain(acc.chain, convId, "trigram", `${collapsedCmds[i]!} → ${collapsedCmds[i + 1]!} → ${collapsedCmds[i + 2]!}`);
  }
  const editedFiles = [...editedCounts.keys()].sort();
  for (let i = 0; i < editedFiles.length; i++) {
    for (let j = i + 1; j < editedFiles.length; j++) {
      const fileA = editedFiles[i]!;
      const fileB = editedFiles[j]!;
      const pKey = `${wsKey}\0${fileA}\0${fileB}`;
      const pEntry = acc.pair.get(pKey) ?? { workspaceKey: wsKey, workspaceLabel: wsLabel, fileA, fileB, sessions: 0, calls: 0, sumTurns: 0 };
      pEntry.sessions += 1;
      pEntry.calls += (editedCounts.get(fileA) ?? 0) + (editedCounts.get(fileB) ?? 0);
      pEntry.sumTurns += turnCount;
      acc.pair.set(pKey, pEntry);
    }
  }
}

export function minePatterns(inputs: MineSessionInput[], options: MineOptions = {}): MineReport {
  const minTurns = Math.max(1, options.minTurns ?? 5);
  const includeSubagents = options.includeSubagents ?? false;
  const workspaceFilter = options.workspaceFilter ?? "all";
  const nowMs = options.nowMs ?? Date.now();
  const cutoffMs =
    typeof options.days === "number" && options.days > 0 ? nowMs - options.days * 86_400_000 : null;

  let internalSubagentsIgnored = 0;
  let discardedLowTurns = 0;
  const valid: MineSessionInput[] = [];

  for (const item of inputs) {
    if (!includeSubagents && item.summary.parentConversationId) {
      internalSubagentsIgnored += 1;
      continue;
    }
    if (!matchesWorkspaceFilter(item.summary, workspaceFilter)) continue;
    if (cutoffMs !== null && item.summary.lastModifiedTime) {
      const ts = Date.parse(item.summary.lastModifiedTime);
      if (Number.isFinite(ts) && ts < cutoffMs) continue;
    }
    if (item.analysis.turnCount < minTurns) {
      discardedLowTurns += 1;
      continue;
    }
    valid.push(item);
  }

  const baselinePool = options.baselineCandidates ? [...inputs, ...options.baselineCandidates] : inputs;
  const baseline = resolveBaselineT0(valid, baselinePool, minTurns, options.baselineT0Override);
  const descriptors = valid.map((item) => buildWorkspaceDescriptor(item.summary.workspaceUris));
  const wsLabels = assignWorkspaceDisplayLabels(descriptors);
  const validTimes = valid
    .map((v) => v.summary.lastModifiedTime)
    .filter((t) => t.length > 0 && Number.isFinite(Date.parse(t)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));

  const acc = createAccumulators();
  let validTurnsTotal = 0;

  for (let idx = 0; idx < valid.length; idx++) {
    const { summary, analysis, toolSteps } = valid[idx]!;
    const desc = descriptors[idx]!;
    const wsLabel = wsLabels.get(desc.key) ?? desc.baseLabel;
    const wsRoots = summary.workspaceUris;
    const stepAttr = buildStepAttributionMap(analysis);
    const classified = classifySessionProfile(toolSteps, options.domainPath);

    validTurnsTotal += analysis.turnCount;
    acc.wsSessionCounts.set(desc.key, (acc.wsSessionCounts.get(desc.key) ?? 0) + 1);

    const idleSplit = computeIdleSplit(analysis, baseline.value, classified.mcpCalls);
    const matrixKey = `${desc.key}\0${classified.profile}`;
    const mEntry = acc.matrix.get(matrixKey) ?? {
      workspaceKey: desc.key,
      workspaceLabel: wsLabel,
      profile: classified.profile,
      sessions: 0,
      turns: 0,
      sumT0: 0,
      mcpZeroSessions: 0,
      busts: 0,
      idleFreshEst: 0,
      idleCacheEst: 0,
    };
    mEntry.sessions += 1;
    mEntry.turns += analysis.turnCount;
    mEntry.sumT0 += analysis.turn0FreshInput;
    if (classified.mcpCalls === 0) mEntry.mcpZeroSessions += 1;
    mEntry.busts += analysis.cacheBustCount;
    mEntry.idleFreshEst += idleSplit.idleFreshEst;
    mEntry.idleCacheEst += idleSplit.idleCacheEst;
    acc.matrix.set(matrixKey, mEntry);

    const sortedSteps = [...toolSteps].sort((a, b) => a.stepIdx - b.stepIdx);
    const collapsedCmds: string[] = [];
    const editedCounts = new Map<string, number>();

    let firstWriteStepIdx: number | null = null;
    for (const s of sortedSteps) {
      if (WRITE_TOOL_NAMES.has(s.toolName)) {
        const rawPath = extractStepFilePath(s);
        if (rawPath && !isTransientArtifact(rawPath)) {
          firstWriteStepIdx = s.stepIdx;
          break;
        }
      }
    }

    const ewEntry = acc.earlyWs.get(desc.key) ?? {
      workspaceKey: desc.key,
      workspaceLabel: wsLabel,
      sessions: 0,
      withSubagentSessions: 0,
      implicitProbeSessions: 0,
      subagentCalls: 0,
      subagentDeltaSum: 0,
      earlyReadAuc: 0,
    };
    ewEntry.sessions += 1;
    if (classified.subagentCalls > 0) ewEntry.withSubagentSessions += 1;
    let earlyReadsBeforeWrite = 0;

    for (const s of sortedSteps) {
      const attr = stepAttr.get(s.stepIdx) ?? { turnIndex: null, deltaTokens: 0, auc: 0 };

      if (s.toolName === "run_command") {
        const rawCmd = s.commandLine ?? (s.target !== s.toolName ? s.target : "");
        const normCmd = normalizeCommandLine(rawCmd, wsRoots);
        const isErr = s.isError ?? (s.hasError || s.status === 4 || s.status === 7);
        const cEntry = acc.cmd.get(normCmd) ?? {
          sessions: new Set<string>(),
          calls: 0,
          errors: 0,
          deltaTokensTotal: 0,
          aucTotal: 0,
        };
        cEntry.sessions.add(summary.conversationId);
        cEntry.calls += 1;
        if (isErr) cEntry.errors += 1;
        cEntry.deltaTokensTotal += attr.deltaTokens;
        cEntry.aucTotal += attr.auc;
        acc.cmd.set(normCmd, cEntry);
        if (collapsedCmds[collapsedCmds.length - 1] !== normCmd) collapsedCmds.push(normCmd);
        continue;
      }

      if (s.toolName === "invoke_subagent") {
        ewEntry.subagentCalls += 1;
        ewEntry.subagentDeltaSum += attr.deltaTokens;
        continue;
      }

      if (WRITE_TOOL_NAMES.has(s.toolName)) {
        const rawPath = extractStepFilePath(s);
        if (rawPath && !isTransientArtifact(rawPath)) {
          const rel = toWorkspaceRelativePath(rawPath, wsRoots);
          editedCounts.set(rel, (editedCounts.get(rel) ?? 0) + 1);
        }
        continue;
      }

      if (READ_TOOL_NAMES.has(s.toolName)) {
        const rawPath = extractStepFilePath(s);
        if (!rawPath || isTransientArtifact(rawPath)) continue;
        if (attr.turnIndex !== null && attr.turnIndex >= 1 && attr.turnIndex <= 3) {
          ewEntry.earlyReadAuc += attr.auc;
          if (firstWriteStepIdx === null || s.stepIdx < firstWriteStepIdx) earlyReadsBeforeWrite += 1;

          const rel = toWorkspaceRelativePath(rawPath, wsRoots);
          const efKey = `${desc.key}\0${rel}`;
          const efEntry = acc.earlyFile.get(efKey) ?? {
            workspaceKey: desc.key,
            workspaceLabel: wsLabel,
            filePath: rel,
            sessions: new Set<string>(),
            readsT1T3: 0,
            deltaSum: 0,
            aucTotalT1T3: 0,
          };
          efEntry.sessions.add(summary.conversationId);
          efEntry.readsT1T3 += 1;
          efEntry.deltaSum += attr.deltaTokens;
          efEntry.aucTotalT1T3 += attr.auc;
          acc.earlyFile.set(efKey, efEntry);
        }
      }
    }

    if (classified.subagentCalls === 0 && earlyReadsBeforeWrite >= 5) ewEntry.implicitProbeSessions += 1;
    acc.earlyWs.set(desc.key, ewEntry);
    recordChainsAndPairs(acc, summary.conversationId, desc.key, wsLabel, analysis.turnCount, collapsedCmds, editedCounts);
  }

  const idleTaxMatrix: IdleTaxMatrixRow[] = [...acc.matrix.values()]
    .map((r) => ({
      workspaceKey: r.workspaceKey, workspaceLabel: r.workspaceLabel, profile: r.profile,
      sessions: r.sessions, turns: r.turns,
      avgT0Fresh: Math.round(r.sumT0 / Math.max(1, r.sessions)),
      pctMcpZero: r.mcpZeroSessions / Math.max(1, r.sessions),
      busts: r.busts, idleFreshEst: r.idleFreshEst, idleCacheEst: r.idleCacheEst,
    }))
    .sort((a, b) => b.turns - a.turns || b.sessions - a.sessions || a.workspaceLabel.localeCompare(b.workspaceLabel));

  const topCommands: CommandStatRow[] = [...acc.cmd.entries()]
    .map(([command, v]) => ({
      command, sessions: v.sessions.size, calls: v.calls, errors: v.errors,
      deltaTokensTotal: v.deltaTokensTotal, aucTotal: v.aucTotal,
    }))
    .sort((a, b) => b.aucTotal - a.aucTotal || b.calls - a.calls)
    .slice(0, 20);

  const topCommandChains: CommandChainRow[] = [...acc.chain.values()]
    .filter((v) => v.sessions.size >= 3)
    .map((v) => ({ chain: v.chain, kind: v.kind, sessions: v.sessions.size, occurrences: v.occurrences }))
    .sort((a, b) => b.sessions - a.sessions || b.occurrences - a.occurrences)
    .slice(0, 10);

  const allPairs: CoEditedPairRow[] = [...acc.pair.values()].map((p) => {
    const wsTotal = acc.wsSessionCounts.get(p.workspaceKey) ?? p.sessions;
    return {
      workspaceKey: p.workspaceKey,
      workspaceLabel: p.workspaceLabel,
      fileA: p.fileA,
      fileB: p.fileB,
      sessions: p.sessions,
      workspaceSessions: wsTotal,
      pctWorkspace: p.sessions / Math.max(1, wsTotal),
      calls: p.calls,
      avgTurns: Math.round((p.sumTurns / Math.max(1, p.sessions)) * 10) / 10,
    };
  });

  const coEditMinSessionsThreshold = allPairs.some((p) => p.sessions >= 3) ? 3 : 2;
  const coEditedPairs = allPairs
    .filter((p) => p.sessions >= coEditMinSessionsThreshold)
    .sort((a, b) => b.sessions - a.sessions || b.avgTurns - a.avgTurns || b.calls - a.calls)
    .slice(0, 15);

  const earlyProbeByWorkspace: EarlyWorkspaceProbeRow[] = [...acc.earlyWs.values()]
    .map((w) => ({
      workspaceKey: w.workspaceKey,
      workspaceLabel: w.workspaceLabel,
      sessions: w.sessions,
      withSubagentSessions: w.withSubagentSessions,
      implicitProbeSessions: w.implicitProbeSessions,
      subagentAvgDelta: w.subagentCalls > 0 ? Math.round(w.subagentDeltaSum / w.subagentCalls) : 0,
      earlyReadAuc: w.earlyReadAuc,
    }))
    .sort((a, b) => b.sessions - a.sessions || b.earlyReadAuc - a.earlyReadAuc);

  const topEarlyReads: EarlyReadFileRow[] = [...acc.earlyFile.values()]
    .map((f) => ({
      workspaceKey: f.workspaceKey,
      workspaceLabel: f.workspaceLabel,
      filePath: f.filePath,
      sessions: f.sessions.size,
      readsT1T3: f.readsT1T3,
      avgDeltaTokens: Math.round(f.deltaSum / Math.max(1, f.readsT1T3)),
      aucTotalT1T3: f.aucTotalT1T3,
    }))
    .sort((a, b) => b.aucTotalT1T3 - a.aucTotalT1T3 || b.readsT1T3 - a.readsT1T3)
    .slice(0, 15);

  return {
    header: {
      validSessions: valid.length,
      validTurns: validTurnsTotal,
      discardedLowTurns,
      subagentsIgnored: options.externalCounts?.subagentsIgnored ?? internalSubagentsIgnored,
      skippedErrors: options.externalCounts?.skippedErrors ?? 0,
      skippedEmpty: options.externalCounts?.skippedEmpty ?? 0,
      periodStartIso: validTimes[0] ?? null,
      periodEndIso: validTimes[validTimes.length - 1] ?? null,
      baselineT0: baseline.value,
      baselineOrigin: baseline.origin,
      elapsedMs: options.elapsedMs ?? 0,
    },
    idleTaxMatrix,
    topCommands,
    topCommandChains,
    coEditedPairs,
    coEditMinSessionsThreshold,
    earlyProbeByWorkspace,
    topEarlyReads,
  };
}
