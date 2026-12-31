import { analyzeContextBreakdown, type ContextBreakdown } from "./context-breakdown.ts";
import { buildInlineScriptsReport, extractInlineScriptEvents } from "./inline-scripts.ts";
import { minePatterns, type MineSessionInput } from "./mine.ts";
import { buildSessionHygiene } from "./session-hygiene.ts";
import {
  normalizeRoleTag,
  normalizeTaskTitle,
  resolveSubagentDisplayLabel,
} from "./subagent-labels.ts";
import { buildSubagentTree } from "./subagent-tree.ts";
import {
  buildBundleBaseName,
  DEFAULT_SLUG_MAX_LEN,
  resolveBundleFamily,
  slugifyBundleSegment,
  type ResolvedBundleFamily,
} from "./bundle-family.ts";
import {
  BUNDLE_JSON_FILE_NAME,
  BUNDLE_SCHEMA_VERSION,
  OVERVIEW_FILE_NAME,
  type BuildBundleDocumentParams,
  type BundleDocument,
  type BundleFileEntry,
  type BundleHygieneMatrixRow,
  type BundleMeta,
  type BundleOverview,
  type BundleOverviewKpis,
  type BundleSessionEntry,
} from "./bundle-types.ts";

export {
  buildBundleBaseName,
  BUNDLE_JSON_FILE_NAME,
  BUNDLE_SCHEMA_VERSION,
  DEFAULT_SLUG_MAX_LEN,
  OVERVIEW_FILE_NAME,
  resolveBundleFamily,
  slugifyBundleSegment,
  type BuildBundleDocumentParams,
  type BundleDocument,
  type BundleFileEntry,
  type BundleHygieneMatrixRow,
  type BundleMeta,
  type BundleOverview,
  type BundleOverviewKpis,
  type BundleSessionEntry,
  type ResolvedBundleFamily,
};

function resolveSessionTimestamps(input: MineSessionInput): {
  startedAtMs: number | null;
  endedAtMs: number | null;
  durationMs: number | null;
} {
  let startedAtMs: number | null = null;
  let endedAtMs: number | null = null;

  for (const t of input.analysis.turns) {
    if (typeof t.timestampMs === "number" && Number.isFinite(t.timestampMs) && t.timestampMs > 0) {
      if (startedAtMs === null || t.timestampMs < startedAtMs) startedAtMs = t.timestampMs;
      if (endedAtMs === null || t.timestampMs > endedAtMs) endedAtMs = t.timestampMs;
    }
  }

  if (input.startedAtMs !== null && input.startedAtMs !== undefined && input.startedAtMs > 0) {
    startedAtMs = startedAtMs === null ? input.startedAtMs : Math.min(startedAtMs, input.startedAtMs);
  }
  if (input.endedAtMs !== null && input.endedAtMs !== undefined && input.endedAtMs > 0) {
    endedAtMs = endedAtMs === null ? input.endedAtMs : Math.max(endedAtMs, input.endedAtMs);
  }

  if (startedAtMs === null && endedAtMs === null && input.summary.lastModifiedTime) {
    const parsed = Date.parse(input.summary.lastModifiedTime);
    if (Number.isFinite(parsed) && parsed > 0) {
      startedAtMs = parsed;
      endedAtMs = parsed;
    }
  }

  const durationMs =
    startedAtMs !== null && endedAtMs !== null ? Math.max(0, endedAtMs - startedAtMs) : null;
  return { startedAtMs, endedAtMs, durationMs };
}

function compareInputsChronologically(a: MineSessionInput, b: MineSessionInput): number {
  const ta = resolveSessionTimestamps(a);
  const tb = resolveSessionTimestamps(b);
  const aStart = ta.startedAtMs ?? ta.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  const bStart = tb.startedAtMs ?? tb.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  if (aStart !== bStart) return aStart - bStart;
  const aEnd = ta.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  const bEnd = tb.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  if (aEnd !== bEnd) return aEnd - bEnd;
  return a.summary.conversationId.localeCompare(b.summary.conversationId);
}

function resolveDisplayFields(
  input: MineSessionInput,
  role: "parent" | "subagent",
): { displayLabel: string; taskTitle: string | null; agentName: string | null } {
  const agentName = normalizeRoleTag(input.subagentType ?? input.summary.agentName) || null;
  const taskTitle =
    normalizeTaskTitle(
      input.taskTitle ?? input.summary.taskTitle,
      agentName,
      input.summary.conversationId,
    ) || null;

  if (role === "subagent") {
    const displayLabel = resolveSubagentDisplayLabel({
      conversationId: input.summary.conversationId,
      title: input.summary.title,
      taskTitle,
      agentName,
      fallback: input.summary.title.trim() || "(sem título)",
    });
    return { displayLabel, taskTitle, agentName };
  }

  const rawTitle = input.summary.title.trim();
  const displayLabel =
    rawTitle && rawTitle !== "(sem título)" && rawTitle !== "(direto do .db)"
      ? rawTitle
      : resolveSubagentDisplayLabel({
          conversationId: input.summary.conversationId,
          title: rawTitle,
          taskTitle,
          agentName,
          fallback: rawTitle || "(sem título)",
        });
  return { displayLabel, taskTitle, agentName };
}

function ensureBreakdown(input: MineSessionInput): ContextBreakdown {
  if (input.contextBreakdown) return input.contextBreakdown;
  return analyzeContextBreakdown({
    analysis: input.analysis,
    lastGenBlob: null,
    steps: input.toolSteps.map((toolStep) => ({
      stepIdx: toolStep.stepIdx,
      stepType: 132,
      toolStep,
    })),
  });
}

function buildEntry(
  input: MineSessionInput,
  role: "parent" | "subagent",
  depth: number,
  parentId: string | null,
  fileName: string,
  compact: boolean,
  baselineT0: number,
  baselineSource: string,
  domainPath?: string,
  nodeErrorCount?: number,
): BundleSessionEntry {
  const breakdown = ensureBreakdown(input);
  const { displayLabel, taskTitle, agentName } = resolveDisplayFields(input, role);
  const { startedAtMs, endedAtMs, durationMs } = resolveSessionTimestamps(input);
  const sessionHygiene = buildSessionHygiene(input.analysis, input.toolSteps, breakdown, {
    workspaceUris: input.summary.workspaceUris,
    baselineT0,
    baselineSource,
    domainPath,
  });
  const inlineScripts = buildInlineScriptsReport(
    extractInlineScriptEvents({
      sessionId: input.summary.conversationId,
      analysis: input.analysis,
      toolSteps: input.toolSteps,
      workspaceUris: input.summary.workspaceUris,
      maxCompactLen: compact ? 140 : Number.POSITIVE_INFINITY,
    }),
  );

  const toolErrors = input.toolSteps.filter(
    (s) => s.isError ?? (s.hasError || s.status === 4 || s.status === 7),
  ).length;
  const errorCount = Math.max(toolErrors, input.stepErrorCount ?? 0, nodeErrorCount ?? 0);

  return {
    role,
    depth,
    parentId,
    fileName,
    displayLabel,
    taskTitle,
    agentName,
    startedAtMs,
    endedAtMs,
    durationMs,
    errorCount,
    summary: input.summary,
    analysis: input.analysis,
    contextBreakdown: breakdown,
    sessionHygiene,
    inlineScripts,
  };
}

/** Builds a self-contained `BundleDocument` for a session family. */
export function buildBundleDocument(params: BuildBundleDocumentParams): BundleDocument {
  const compact = Boolean(params.compact);
  const sortedDescendants = [...params.descendantInputs].sort(compareInputsChronologically);
  const allInputs = [params.parentInput, ...sortedDescendants];
  const totalSessions = allInputs.length;
  const padWidth = totalSessions >= 100 ? 3 : 2;
  const rootShortId = params.rootSessionId.slice(0, 8);

  const subagentTree = buildSubagentTree(params.parentInput, sortedDescendants);
  const nodeById = new Map(subagentTree.nodes.map((n) => [n.id, n]));

  const generatedAt = params.generatedAt ?? new Date().toISOString();
  const parsedGeneratedAt = Date.parse(generatedAt);
  const nowMs = Number.isFinite(parsedGeneratedAt) ? parsedGeneratedAt : Date.now();

  const mine = minePatterns(allInputs, {
    workspaceFilter: "all",
    minTurns: 1,
    includeSubagents: true,
    withSubagents: true,
    expandInlineScripts: true,
    sessionIds: [params.rootSessionId],
    baselineT0Override: params.baselineT0Override,
    domainPath: params.domainPath,
    nowMs,
  });

  const parentFileName = `${String(1).padStart(padWidth, "0")}-parent-${rootShortId}.md`;
  const sessions: BundleSessionEntry[] = [
    buildEntry(
      params.parentInput,
      "parent",
      params.depthById?.get(params.rootSessionId) ?? 0,
      params.parentById?.get(params.rootSessionId) ?? null,
      parentFileName,
      compact,
      mine.header.baselineT0,
      mine.header.baselineOrigin,
      params.domainPath,
      nodeById.get(params.rootSessionId)?.errorCount,
    ),
  ];

  sortedDescendants.forEach((child, idx) => {
    const childId = child.summary.conversationId;
    const childShortId = childId.slice(0, 8);
    const { taskTitle, agentName } = resolveDisplayFields(child, "subagent");
    const slugSource = taskTitle || agentName || "subagent";
    const slug = slugifyBundleSegment(slugSource, DEFAULT_SLUG_MAX_LEN);
    const fileIdx = String(idx + 2).padStart(padWidth, "0");
    const fileName = `${fileIdx}-sub-${childShortId}-${slug}.md`;
    sessions.push(
      buildEntry(
        child,
        "subagent",
        params.depthById?.get(childId) ?? 1,
        params.parentById?.get(childId) ?? child.summary.parentConversationId ?? params.rootSessionId,
        fileName,
        compact,
        mine.header.baselineT0,
        mine.header.baselineOrigin,
        params.domainPath,
        nodeById.get(childId)?.errorCount,
      ),
    );
  });

  let familyStartMs: number | null = null;
  let familyEndMs: number | null = null;
  let sumDurationMs = 0;
  for (const s of sessions) {
    if (s.startedAtMs !== null && (familyStartMs === null || s.startedAtMs < familyStartMs)) {
      familyStartMs = s.startedAtMs;
    }
    if (s.endedAtMs !== null && (familyEndMs === null || s.endedAtMs > familyEndMs)) {
      familyEndMs = s.endedAtMs;
    }
    if (s.durationMs !== null) sumDurationMs += s.durationMs;
  }
  const wallClockMs =
    familyStartMs !== null && familyEndMs !== null ? Math.max(0, familyEndMs - familyStartMs) : null;
  const parallelismRatio =
    wallClockMs !== null && wallClockMs > 0
      ? Math.round((sumDurationMs / wallClockMs) * 100) / 100
      : null;

  const r = subagentTree.rollup;
  const totalInput = r.combinedFreshInput + r.combinedCacheRead;
  const kpis: BundleOverviewKpis = {
    parentCount: 1,
    subagentCount: r.subagentCount,
    zeroTurnCount: r.zeroTurnCount,
    totalTurns: r.combinedTurns,
    startedAtMs: familyStartMs,
    endedAtMs: familyEndMs,
    wallClockMs,
    sumDurationMs,
    parallelismRatio,
    parentPeakContextTokens: r.parentPeakContextTokens,
    maxChildPeakContextTokens: r.maxChildPeakContextTokens,
    totalFreshInput: r.combinedFreshInput,
    totalCacheRead: r.combinedCacheRead,
    totalOutput: r.combinedOutput,
    totalThinking: r.combinedThinking,
    totalReply: r.combinedReply,
    cacheHitRatio: totalInput > 0 ? r.combinedCacheRead / totalInput : 0,
    mcpCalls: r.combinedMcpCalls,
    writeCalls: r.combinedWriteCalls,
    shellCalls: r.combinedShellCalls,
    errorCount: r.combinedErrors,
  };

  const hygieneMatrix: BundleHygieneMatrixRow[] = sessions.map((s) => {
    const h = s.sessionHygiene;
    const badges = h.alerts
      .filter((a) => a.severity === "WARN" || a.severity === "HIGH")
      .map((a) => ({ code: a.code, severity: a.severity }));
    const warnCount = badges.filter((b) => b.severity === "WARN").length;
    const highCount = badges.filter((b) => b.severity === "HIGH").length;
    return {
      role: s.role,
      depth: s.depth,
      conversationId: s.summary.conversationId,
      shortId: s.summary.conversationId.slice(0, 8),
      displayLabel: s.displayLabel,
      fileName: s.fileName,
      primaryModel: s.analysis.turnCount > 0 ? s.analysis.primaryModel : null,
      models: s.analysis.turnCount > 0 ? [...s.analysis.models] : [],
      turns: s.analysis.turnCount,
      t0Fresh: s.analysis.turn0FreshInput,
      peakContextTokens: s.analysis.peakInputTokens,
      currentContextTokens: s.contextBreakdown.currentContextTokens,
      step0Subagent: h.step0.usedSubagent,
      step0Probe: h.step0.implicitProbeT1T3,
      inlineScriptPct: h.commands.inlineScriptSharePct,
      paginatedReadsCount: h.activeWindow.paginatedReadsCount,
      paginatedReadsTokens: h.activeWindow.paginatedReadsTokens,
      paginatedShareOfContext: h.activeWindow.paginatedShareOfContext,
      duplicateReadsCount: h.activeWindow.duplicateReadsCount,
      duplicateReadsTokens: h.activeWindow.duplicateReadsTokens,
      duplicateSharePct: h.activeWindow.duplicateSharePct,
      cacheBustCount: s.analysis.cacheBustCount,
      ttlCacheBustCount: s.analysis.ttlCacheBustCount,
      errorCount: s.errorCount,
      warnCount,
      highCount,
      badges,
    };
  });

  return {
    meta: {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      inspectorVersion: params.inspectorVersion,
      generatedAt,
      rootSessionId: params.rootSessionId,
      rootShortId,
      requestedSessionId: params.requestedSessionId,
      climbedToParent: params.climbedToParent,
      totalSessions,
      compact,
      files: [],
    },
    overview: {
      kpis,
      subagentTree,
      hygieneMatrix,
    },
    mine,
    sessions,
  };
}
