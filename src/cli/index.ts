#!/usr/bin/env bun
import { aggregateSessions, analyzeSession, compareRoutingModes, type SessionAnalysis } from "../core/analyzer.ts";
import {
  analyzeContextBreakdown,
  selectLatestSnapshotBlob,
  type ContextBreakdown,
  type ContextStepRef,
} from "../core/context-breakdown.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import { buildInlineScriptsReport, extractInlineScriptEvents } from "../core/inline-scripts.ts";
import { buildSessionHygiene } from "../core/session-hygiene.ts";
import { parseToolStep, type ToolStepRecord } from "../core/steps.ts";
import { extractPlannerStepTimestamps } from "../core/turn-timestamps.ts";
import { buildSubagentTree } from "../core/subagent-tree.ts";
import { analyzeTtlCurve } from "../core/ttl-curve.ts";
import { loadChildSessionSummaries, loadConversationRaw, loadSessionSummaries } from "../storage/bun-sqlite.ts";
import { discoverAntigravityPaths, probeAntigravityCandidates } from "../storage/discovery.ts";
import type { SessionSummary } from "../storage/driver.ts";
import { parseArgs, type CliFlags } from "./args.ts";
import { parseBundleArgs, runBundleCommand } from "./bundle-runner.ts";
import {
  formatAggregateReportMd,
  formatContextBreakdownMd,
  formatSessionInspectMd,
  formatWorkspacesTable,
  formatRoutingComparisonMd,
  formatTtlCurveMd,
} from "./formatters.ts";
import { formatCommandHelp, formatMainHelp } from "./help.ts";
import { formatSessionHygieneMd } from "./hygiene-formatter.ts";
import { formatInspectInlineScriptsMd } from "./inline-scripts-formatter.ts";
import { executeMineReport, formatMineReportMd, loadMineSessionInput } from "./mine-formatter.ts";
import { formatSubagentTreeMd } from "./subagent-formatter.ts";
import { parseWatchArgs, runWatchCommand } from "./watch.ts";

function filterSessions(sessions: SessionSummary[], flags: CliFlags): SessionSummary[] {
  const needle = flags.workspace.toLowerCase();
  return sessions.filter((s) => {
    if (!flags.includeSubagents && s.parentConversationId) return false;
    if (!needle) return true;
    return s.workspaceUris.some((u) => u.toLowerCase().includes(needle));
  });
}

function buildSessionAnalysis(
  summary: SessionSummary,
  raw: NonNullable<ReturnType<typeof loadConversationRaw>>,
): {
  analysis: SessionAnalysis;
  genTurns: ReturnType<typeof parseGenMetadata>[];
  toolSteps: ToolStepRecord[];
  steps: ContextStepRef[];
} {
  const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
  const toolSteps: ToolStepRecord[] = [];
  const steps: ContextStepRef[] = [];

  for (const r of raw.stepRows) {
    const toolStep = parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload);
    if (toolStep) toolSteps.push(toolStep);
    steps.push({ stepIdx: r.idx, stepType: r.step_type, toolStep });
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
  return { analysis, genTurns, toolSteps, steps };
}

function runSessionAnalysis(
  conversationsDir: string,
  summary: SessionSummary,
): SessionAnalysis | null {
  const raw = loadConversationRaw(conversationsDir, summary.conversationId);
  if (!raw || raw.genRows.length === 0) return null;
  return buildSessionAnalysis(summary, raw).analysis;
}

function runSessionAnalysisWithBreakdown(
  conversationsDir: string,
  summary: SessionSummary,
  allowZeroTurns = false,
): {
  analysis: SessionAnalysis;
  toolSteps: ToolStepRecord[];
  breakdown: ContextBreakdown;
  subagentType: string | null;
  taskTitle: string | null;
} | null {
  const raw = loadConversationRaw(conversationsDir, summary.conversationId, { includeLastGenBlob: true });
  if (!raw || (raw.genRows.length === 0 && !allowZeroTurns)) return null;

  const { analysis, genTurns, toolSteps, steps } = buildSessionAnalysis(summary, raw);
  const chosen = selectLatestSnapshotBlob(raw.genRows);
  const chosenTurn = chosen ? genTurns.find((g) => g.genIdx === chosen.idx) : genTurns[genTurns.length - 1];
  const breakdown = analyzeContextBreakdown({
    analysis,
    lastGenBlob: chosen?.data ?? raw.lastGenBlob,
    steps,
    genIdx: chosen?.idx ?? chosenTurn?.genIdx ?? null,
    contextLimitTokens: chosenTurn?.contextLimitTokens,
  });
  const subagentType =
    genTurns.find((g) => g.subagentType)?.subagentType ??
    summary.agentName ??
    raw.subagentMeta?.agentName ??
    null;
  const taskTitle = summary.taskTitle ?? raw.subagentMeta?.taskTitle ?? null;
  return { analysis, toolSteps, breakdown, subagentType, taskTitle };
}

function resolveTargetSummary(sessions: SessionSummary[], query: string): SessionSummary {
  const target = sessions.find((s) => s.conversationId.startsWith(query));
  return (
    target ?? {
      conversationId: query,
      title: "(direto do .db)",
      stepCount: 0,
      lastModifiedTime: "",
      workspaceUris: [],
      parentConversationId: "",
    }
  );
}

export interface SessionScanResult<T = SessionAnalysis> {
  analyses: T[];
  attempted: number;
  skippedEmpty: number;
  skippedErrors: number;
  failedConversationIds: string[];
}

/**
 * Scans matched sessions wrapping each DB read/parse in an individual try/catch
 * so corrupted or transient `.db` files are counted and skipped instead of aborting.
 */
export function scanSessionsResilient<T = SessionAnalysis>(
  conversationsDir: string,
  matchedSessions: SessionSummary[],
  limit?: number,
  analyzeOne: (dir: string, summary: SessionSummary) => T | null = runSessionAnalysis as (
    dir: string,
    summary: SessionSummary,
  ) => T | null,
): SessionScanResult<T> {
  const maxSessions = limit ?? matchedSessions.length;
  const analyses: T[] = [];
  const failedConversationIds: string[] = [];
  let attempted = 0;
  let skippedEmpty = 0;
  let skippedErrors = 0;

  for (const s of matchedSessions) {
    if (analyses.length >= maxSessions) break;
    attempted += 1;
    try {
      const a = analyzeOne(conversationsDir, s);
      if (a) {
        analyses.push(a);
      } else {
        skippedEmpty += 1;
      }
    } catch {
      skippedErrors += 1;
      failedConversationIds.push(s.conversationId);
    }
  }

  return { analyses, attempted, skippedEmpty, skippedErrors, failedConversationIds };
}

function analyzeMatchedSessions(
  conversationsDir: string,
  sessions: SessionSummary[],
  flags: CliFlags,
  limit?: number,
): SessionAnalysis[] {
  const matched = filterSessions(sessions, flags);
  return scanSessionsResilient(conversationsDir, matched, limit).analyses;
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  if (rawArgv[0] === "bundle") {
    try {
      const bundleOpts = parseBundleArgs(rawArgv);
      if (bundleOpts.help) {
        console.log(formatCommandHelp("bundle"));
        return;
      }
      runBundleCommand(bundleOpts);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    return;
  }

  const { cmd, positional, flags } = parseArgs(rawArgv);
  if (cmd === "help") {
    const topic = positional[0];
    console.log(topic ? formatCommandHelp(topic) : formatMainHelp());
    return;
  }
  if (cmd === "--help" || cmd === "-h") {
    console.log(formatMainHelp());
    return;
  }
  if (flags.help) {
    console.log(formatCommandHelp(cmd));
    return;
  }

  if (cmd === "watch") {
    let watchOpts;
    try {
      watchOpts = parseWatchArgs(rawArgv);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    const paths = discoverAntigravityPaths(watchOpts.dataDir);
    await runWatchCommand(paths.summariesDb, paths.conversationsDir, watchOpts);
    return;
  }

  if (cmd === "doctor") {
    const probes = probeAntigravityCandidates(flags.dataDir);
    let chosenRoot: string | null = null;
    let summaryCount = 0;
    let errorMsg: string | undefined;
    try {
      const chosen = discoverAntigravityPaths(flags.dataDir);
      const { sessions } = loadSessionSummaries(chosen.summariesDb);
      chosenRoot = chosen.rootDir;
      summaryCount = sessions.length;
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
      process.exitCode = 1;
    }

    if (flags.format === "json") {
      console.log(
        JSON.stringify(
          {
            candidates: probes,
            selected: chosenRoot,
            summaryCount,
            ...(errorMsg ? { error: errorMsg } : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    console.log("| Origem | Caminho | summaries.db | Sessões (.db) |");
    console.log("| :--- | :--- | :---: | ---: |");
    for (const p of probes) {
      console.log(
        `| ${p.source} | \`${p.rootDir}\` | ${p.hasSummariesDb ? "sim" : "não"} | ${p.conversationDbCount} |`,
      );
    }
    if (chosenRoot) {
      console.log(
        `\nSelecionado: \`${chosenRoot}\` (${summaryCount} resumos em conversation_summaries.db)`,
      );
    } else if (errorMsg) {
      console.error(`\n${errorMsg}`);
    }
    return;
  }

  const paths = discoverAntigravityPaths(flags.dataDir);
  const { sessions } = loadSessionSummaries(paths.summariesDb);

  if (cmd === "workspaces") {
    const counts = new Map<string, number>();
    for (const s of sessions) {
      const keys = s.workspaceUris.length > 0 ? s.workspaceUris : [""];
      for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    console.log(
      flags.format === "json"
        ? JSON.stringify(Object.fromEntries(counts), null, 2)
        : formatWorkspacesTable(counts),
    );
    return;
  }

  if (cmd === "context") {
    const query = positional[0];
    let summary: SessionSummary | undefined;
    let result: { analysis: SessionAnalysis; breakdown: ContextBreakdown } | null = null;

    if (query) {
      summary = resolveTargetSummary(sessions, query);
      result = runSessionAnalysisWithBreakdown(paths.conversationsDir, summary);
    } else {
      const matched = filterSessions(sessions, flags);
      for (const candidate of matched) {
        try {
          const candidateResult = runSessionAnalysisWithBreakdown(paths.conversationsDir, candidate);
          if (candidateResult) {
            summary = candidate;
            result = candidateResult;
            break;
          }
        } catch {
          // Pula sessão transientemente ilegível ao buscar a mais recente
        }
      }
    }

    if (!result || !summary) {
      console.error(
        query
          ? `Sessão não encontrada ou sem gen_metadata: ${query}`
          : "Nenhuma sessão com gen_metadata encontrada para o filtro informado.",
      );
      process.exit(1);
    }

    console.log(
      flags.format === "json"
        ? JSON.stringify(result.breakdown, null, 2)
        : formatContextBreakdownMd(result.breakdown, { title: summary.title }),
    );
    return;
  }

  if (cmd === "inspect") {
    const query = positional[0];
    if (!query) {
      console.error("Informe o conversation_id (ou prefixo) para inspecionar.");
      process.exit(1);
    }
    const summary = resolveTargetSummary(sessions, query);
    const parentInput = flags.subagents
      ? loadMineSessionInput(paths.conversationsDir, summary, { allowZeroTurns: true })
      : null;
    const result = parentInput
      ? {
          analysis: parentInput.analysis,
          toolSteps: parentInput.toolSteps,
          breakdown: parentInput.contextBreakdown!,
          subagentType: parentInput.subagentType ?? summary.agentName ?? null,
          taskTitle: parentInput.taskTitle ?? summary.taskTitle ?? null,
        }
      : runSessionAnalysisWithBreakdown(paths.conversationsDir, summary, true);
    if (!result) {
      console.error(`Sessão não encontrada ou ilegível: ${query}`);
      process.exit(1);
    }
    const sessionHygiene = flags.mine
      ? buildSessionHygiene(result.analysis, result.toolSteps, result.breakdown, {
          workspaceUris: summary.workspaceUris,
          baselineT0: flags.baselineT0,
          domainPath: flags.domainPath,
        })
      : undefined;

    let subagentTree;
    if (flags.subagents && parentInput) {
      const childSummaries = loadChildSessionSummaries(paths.summariesDb, summary.conversationId);
      const childInputs = childSummaries
        .map((c) => loadMineSessionInput(paths.conversationsDir, c, { allowZeroTurns: true }))
        .filter((x): x is NonNullable<typeof x> => x !== null);
      subagentTree = buildSubagentTree(parentInput, childInputs);
    }

    const inlineScripts = flags.expandInlineScripts
      ? buildInlineScriptsReport(
          extractInlineScriptEvents({
            sessionId: summary.conversationId,
            analysis: result.analysis,
            toolSteps: result.toolSteps,
            workspaceUris: summary.workspaceUris,
          }),
        )
      : undefined;

    if (flags.format === "json") {
      console.log(
        JSON.stringify(
          {
            ...result.analysis,
            contextBreakdown: result.breakdown,
            ...(sessionHygiene ? { sessionHygiene } : {}),
            ...(subagentTree ? { subagentTree } : {}),
            ...(inlineScripts ? { inlineScripts } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      const sections = [
        formatSessionInspectMd(result.analysis, result.breakdown, {
          taskTitle: result.taskTitle,
          agentName: summary.agentName || result.subagentType,
          subagentType: result.subagentType,
        }),
      ];
      if (sessionHygiene) sections.push(formatSessionHygieneMd(sessionHygiene));
      if (subagentTree) sections.push(formatSubagentTreeMd(subagentTree));
      if (inlineScripts) sections.push(formatInspectInlineScriptsMd(inlineScripts));
      console.log(sections.join("\n\n"));
    }
    return;
  }

  if (cmd === "models") {
    const analyses = analyzeMatchedSessions(
      paths.conversationsDir,
      sessions,
      flags,
      flags.hasExplicitLast ? flags.last : undefined,
    );
    const report = compareRoutingModes(flags.workspace || "ALL", analyses, flags.minTurns);
    console.log(
      flags.format === "json" ? JSON.stringify(report, null, 2) : formatRoutingComparisonMd(report),
    );
    return;
  }

  if (cmd === "mine") {
    const report = executeMineReport(
      paths.conversationsDir,
      sessions,
      {
        workspace: flags.workspace || "all",
        minTurns: flags.minTurns,
        days: flags.days,
        baselineT0: flags.baselineT0,
        domainPath: flags.domainPath,
        includeSubagents: flags.includeSubagents,
        withSubagents: flags.withSubagents,
        expandInlineScripts: flags.expandInlineScripts,
        sessions: flags.sessions,
        summariesDbPath: paths.summariesDb,
        format: flags.format,
      },
      scanSessionsResilient,
    );
    console.log(
      flags.format === "json" ? JSON.stringify(report, null, 2) : formatMineReportMd(report),
    );
    return;
  }

  if (cmd === "ttl-curve") {
    const matched = filterSessions(sessions, flags);
    const scan = scanSessionsResilient(paths.conversationsDir, matched, flags.limit);
    const report = analyzeTtlCurve(scan.analyses, {
      workspaceFilter: flags.workspace || "ALL",
      modelFilter: flags.model || undefined,
    });
    if (scan.skippedErrors > 0) {
      console.error(
        `Aviso: ${scan.skippedErrors} sessão(ões) ilegível(is) ignorada(s) em ttl-curve.`,
      );
    }
    console.log(
      flags.format === "json" ? JSON.stringify(report, null, 2) : formatTtlCurveMd(report),
    );
    return;
  }

  if (cmd === "sessions" || cmd === "report") {
    const analyses = analyzeMatchedSessions(paths.conversationsDir, sessions, flags, flags.last);
    const report = aggregateSessions(flags.workspace || "ALL", analyses);
    if (flags.format === "json") {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatAggregateReportMd(report));
    }
    return;
  }

  console.error(`Comando desconhecido: ${cmd}. Use "agy-ctx help".`);
  process.exit(1);
}

if (import.meta.main) {
  void main();
}