import { readdirSync } from "node:fs";
import { join } from "node:path";
import { analyzeSession } from "../core/analyzer.ts";
import {
  analyzeContextBreakdown,
  selectLatestSnapshotBlob,
  type ContextStepRef,
} from "../core/context-breakdown.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import { minePatterns, type MineReport, type MineSessionInput } from "../core/mine.ts";
import { extractStepWindowStats, parseToolStep, type ToolStepRecord } from "../core/steps.ts";
import { extractPlannerStepTimestamps } from "../core/turn-timestamps.ts";
import { loadChildSessionSummaries, loadConversationRaw, statDbSignature } from "../storage/bun-sqlite.ts";
import type { SessionSummary } from "../storage/driver.ts";

export interface MineCliArgs {
  workspace: string;
  minTurns: number;
  days?: number;
  baselineT0?: number;
  domainPath?: string;
  includeSubagents: boolean;
  withSubagents?: boolean;
  expandInlineScripts?: boolean;
  sessions?: string[];
  summariesDbPath?: string;
  format: "md" | "json";
}

export interface MineScanResult {
  analyses: MineSessionInput[];
  skippedEmpty: number;
  skippedErrors: number;
}

export function loadMineSessionInput(
  conversationsDir: string,
  summary: SessionSummary,
  options?: { allowZeroTurns?: boolean },
): MineSessionInput | null {
  const raw = loadConversationRaw(conversationsDir, summary.conversationId, { includeLastGenBlob: true });
  if (!raw) return null;
  if (raw.genRows.length === 0 && !options?.allowZeroTurns) return null;

  const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
  const toolSteps: ToolStepRecord[] = [];
  const steps: ContextStepRef[] = [];
  const stepEnvelopes: Array<{
    stepType: number;
    status: number;
    hasError: boolean;
    payload: Uint8Array | null;
    toolStep: ToolStepRecord | null;
  }> = [];

  for (const r of raw.stepRows) {
    const toolStep = parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload);
    if (toolStep) toolSteps.push(toolStep);
    steps.push({ stepIdx: r.idx, stepType: r.step_type, toolStep });
    stepEnvelopes.push({
      stepType: r.step_type,
      status: r.status,
      hasError: r.has_error === 1,
      payload: r.step_payload,
      toolStep,
    });
  }

  const analysis = analyzeSession(
    {
      conversationId: summary.conversationId,
      title: summary.title,
      lastModifiedTime: summary.lastModifiedTime,
    },
    genTurns,
    toolSteps,
    { plannerTimestamps: extractPlannerStepTimestamps(raw.stepRows) },
  );

  const chosen = selectLatestSnapshotBlob(raw.genRows);
  const chosenTurn = chosen ? genTurns.find((g) => g.genIdx === chosen.idx) : genTurns[genTurns.length - 1];
  const contextBreakdown = analyzeContextBreakdown({
    analysis,
    lastGenBlob: chosen?.data ?? raw.lastGenBlob,
    steps,
    genIdx: chosen?.idx ?? chosenTurn?.genIdx ?? null,
    contextLimitTokens: chosenTurn?.contextLimitTokens,
  });

  const windowStats = extractStepWindowStats(stepEnvelopes);
  const subagentType =
    genTurns.find((g) => g.subagentType)?.subagentType ??
    summary.agentName ??
    raw.subagentMeta?.agentName ??
    null;
  const taskTitle = summary.taskTitle ?? raw.subagentMeta?.taskTitle ?? null;

  return {
    summary: {
      ...summary,
      ...(subagentType && !summary.agentName ? { agentName: subagentType } : {}),
      ...(taskTitle && !summary.taskTitle ? { taskTitle } : {}),
    },
    analysis,
    toolSteps,
    contextBreakdown,
    startedAtMs: windowStats.startedAtMs,
    endedAtMs: windowStats.endedAtMs,
    stepErrorCount: windowStats.stepErrorCount,
    subagentType,
    taskTitle,
  };
}

export function resolveSessionSummariesForIds(
  conversationsDir: string,
  allSummaries: SessionSummary[],
  queries: readonly string[],
): SessionSummary[] {
  const selected: SessionSummary[] = [];
  const seen = new Set<string>();
  let dbFilesCache: string[] | null = null;

  for (const rawQ of queries) {
    const q = rawQ.trim();
    if (!q) continue;
    const qLower = q.toLowerCase();
    const summaryMatch = allSummaries.find(
      (s) => s.conversationId.toLowerCase() === qLower || s.conversationId.toLowerCase().startsWith(qLower),
    );
    if (summaryMatch) {
      if (!seen.has(summaryMatch.conversationId)) {
        seen.add(summaryMatch.conversationId);
        selected.push(summaryMatch);
      }
      continue;
    }

    if (statDbSignature(join(conversationsDir, `${q}.db`))) {
      if (!seen.has(q)) {
        seen.add(q);
        selected.push({
          conversationId: q,
          title: "(direto do .db)",
          stepCount: 0,
          lastModifiedTime: "",
          workspaceUris: [],
          parentConversationId: "",
        });
      }
      continue;
    }

    if (dbFilesCache === null) {
      try {
        dbFilesCache = readdirSync(conversationsDir).filter((f) => f.endsWith(".db"));
      } catch {
        dbFilesCache = [];
      }
    }
    const fileMatch = dbFilesCache.find((f) => f.toLowerCase().startsWith(qLower));
    if (fileMatch) {
      const id = fileMatch.slice(0, -3);
      if (!seen.has(id)) {
        seen.add(id);
        selected.push({
          conversationId: id,
          title: "(direto do .db)",
          stepCount: 0,
          lastModifiedTime: "",
          workspaceUris: [],
          parentConversationId: "",
        });
      }
    }
  }

  return selected;
}

function expandDirectChildren(
  roots: SessionSummary[],
  allSummaries: SessionSummary[],
  summariesDbPath?: string,
): SessionSummary[] {
  const expanded: SessionSummary[] = [];
  const seen = new Set<string>();
  const addUnique = (s: SessionSummary) => {
    if (seen.has(s.conversationId)) return;
    seen.add(s.conversationId);
    expanded.push(s);
  };

  for (const root of roots) {
    addUnique(root);
    const children = summariesDbPath
      ? loadChildSessionSummaries(summariesDbPath, root.conversationId)
      : allSummaries.filter((s) => s.parentConversationId === root.conversationId);
    for (const c of children) addUnique(c);
  }
  return expanded;
}

export function executeMineReport(
  conversationsDir: string,
  allSummaries: SessionSummary[],
  args: MineCliArgs,
  scanFn: (
    dir: string,
    matched: SessionSummary[],
    limit?: number,
    analyzeOne?: (dir: string, s: SessionSummary) => MineSessionInput | null,
  ) => MineScanResult,
): MineReport {
  const t0Ms = Date.now();
  const needle = args.workspace.trim().toLowerCase();
  const hasWorkspaceFilter = needle.length > 0 && needle !== "all";
  const sessionQueries = (args.sessions ?? []).map((s) => s.trim()).filter(Boolean);
  const hasSessionFilter = sessionQueries.length > 0;
  const withSubagents = Boolean(args.withSubagents);
  const cutoffMs =
    !hasSessionFilter && typeof args.days === "number" && args.days > 0
      ? t0Ms - args.days * 86_400_000
      : null;

  let candidates = hasSessionFilter
    ? resolveSessionSummariesForIds(conversationsDir, allSummaries, sessionQueries)
    : allSummaries;

  if (withSubagents && hasSessionFilter) {
    candidates = expandDirectChildren(candidates, allSummaries, args.summariesDbPath);
  }

  let subagentsIgnored = 0;
  const matched: SessionSummary[] = [];

  for (const s of candidates) {
    if (hasWorkspaceFilter) {
      const wsMatch =
        needle === "no_workspace"
          ? s.workspaceUris.length === 0
          : s.workspaceUris.some((u) => u.toLowerCase().includes(needle));
      if (!wsMatch) continue;
    }
    if (cutoffMs !== null && s.lastModifiedTime) {
      const ts = Date.parse(s.lastModifiedTime);
      if (Number.isFinite(ts) && ts < cutoffMs) continue;
    }
    if (!args.includeSubagents && !hasSessionFilter && s.parentConversationId) {
      subagentsIgnored += 1;
      continue;
    }
    matched.push(s);
  }

  const analyzeFn = (dir: string, s: SessionSummary) =>
    loadMineSessionInput(dir, s, { allowZeroTurns: hasSessionFilter || withSubagents });

  const scan = scanFn(conversationsDir, matched, undefined, analyzeFn);
  const elapsedMs = Math.max(0, Date.now() - t0Ms);
  return minePatterns(scan.analyses, {
    workspaceFilter: args.workspace || "all",
    minTurns: args.minTurns,
    days: args.days,
    baselineT0Override: args.baselineT0,
    domainPath: args.domainPath,
    includeSubagents: args.includeSubagents,
    withSubagents,
    expandInlineScripts: args.expandInlineScripts,
    sessionIds: sessionQueries,
    nowMs: t0Ms,
    externalCounts: {
      subagentsIgnored,
      skippedErrors: scan.skippedErrors,
      skippedEmpty: scan.skippedEmpty,
    },
    elapsedMs,
  });
}
