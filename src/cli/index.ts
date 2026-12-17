#!/usr/bin/env bun
import { aggregateSessions, analyzeSession, compareRoutingModes, type SessionAnalysis } from "../core/analyzer.ts";
import {
  analyzeContextBreakdown,
  selectLatestSnapshotBlob,
  type ContextBreakdown,
  type ContextStepRef,
} from "../core/context-breakdown.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import { buildSessionHygiene } from "../core/session-hygiene.ts";
import { parseToolStep, type ToolStepRecord } from "../core/steps.ts";
import { analyzeTtlCurve } from "../core/ttl-curve.ts";
import { loadConversationRaw, loadSessionSummaries } from "../storage/bun-sqlite.ts";
import { discoverAntigravityPaths, probeAntigravityCandidates } from "../storage/discovery.ts";
import type { SessionSummary } from "../storage/driver.ts";
import {
  formatAggregateReportMd,
  formatContextBreakdownMd,
  formatSessionInspectMd,
  formatWorkspacesTable,
  formatRoutingComparisonMd,
  formatTtlCurveMd,
} from "./formatters.ts";
import { formatSessionHygieneMd } from "./hygiene-formatter.ts";
import { executeMineReport, formatMineHelp, formatMineReportMd } from "./mine-formatter.ts";
import { parseWatchArgs, runWatchCommand } from "./watch.ts";

interface CliFlags {
  workspace: string;
  model: string;
  last: number;
  limit?: number;
  format: "md" | "json";
  dataDir?: string;
  includeSubagents: boolean;
  minTurns: number;
  hasExplicitLast: boolean;
  days?: number;
  baselineT0?: number;
  domainPath?: string;
  sessions: string[];
  mine: boolean;
  help: boolean;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function parseArgs(argv: string[]): { cmd: string; positional: string[]; flags: CliFlags } {
  const positional: string[] = [];
  const flags: CliFlags = {
    workspace: "",
    model: "",
    last: 10,
    format: "md",
    includeSubagents: false,
    minTurns: 5,
    hasExplicitLast: false,
    sessions: [],
    mine: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
    } else if (arg === "--mine") {
      flags.mine = true;
    } else if ((arg === "--sessions" || arg.startsWith("--sessions=")) && (arg.includes("=") || argv[i + 1])) {
      const raw = arg.startsWith("--sessions=") ? arg.slice("--sessions=".length) : argv[++i]!;
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed && !flags.sessions.includes(trimmed)) flags.sessions.push(trimmed);
      }
    } else if (arg === "--workspace" && argv[i + 1]) {
      flags.workspace = argv[++i]!;
    } else if (arg === "--model" && argv[i + 1]) {
      flags.model = argv[++i]!;
    } else if ((arg === "--last" || arg === "--limit") && argv[i + 1]) {
      const n = parsePositiveInt(argv[++i], 10);
      flags.last = n;
      flags.limit = n;
      flags.hasExplicitLast = true;
    } else if (arg === "--format" && argv[i + 1]) {
      flags.format = argv[++i] === "json" ? "json" : "md";
    } else if (arg === "--data-dir" && argv[i + 1]) {
      flags.dataDir = argv[++i]!;
    } else if (arg === "--include-subagents") {
      flags.includeSubagents = true;
    } else if (arg === "--min-turns" && argv[i + 1]) {
      flags.minTurns = parsePositiveInt(argv[++i], 5);
    } else if (arg === "--days" && argv[i + 1]) {
      const n = parsePositiveInt(argv[++i], 0);
      if (n > 0) flags.days = n;
    } else if (arg === "--baseline-t0" && argv[i + 1]) {
      const n = parsePositiveInt(argv[++i], 0);
      if (n > 0) flags.baselineT0 = n;
    } else if (arg === "--domain-path" && argv[i + 1]) {
      flags.domainPath = argv[++i]!;
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  return { cmd: positional[0] ?? "help", positional: positional.slice(1), flags };
}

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
): { analysis: SessionAnalysis; toolSteps: ToolStepRecord[]; breakdown: ContextBreakdown } | null {
  const raw = loadConversationRaw(conversationsDir, summary.conversationId, { includeLastGenBlob: true });
  if (!raw || raw.genRows.length === 0) return null;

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
  return { analysis, toolSteps, breakdown };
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
  const { cmd, positional, flags } = parseArgs(rawArgv);
  if (cmd === "mine" && flags.help) {
    console.log(formatMineHelp());
    return;
  }
  if (cmd === "help" || cmd === "--help" || cmd === "-h" || (flags.help && cmd === "help")) {
    console.log(`Uso: agy-ctx <comando> [opções]

Comandos:
  workspaces                                      Lista workspaces e quantidade de sessões
  sessions [--workspace <filtro>] [--last 10]     Lista sessões filtradas com resumo de tokens
  inspect <conversation_id|prefixo> [--mine]      Curva detalhada, Pareto, janela e higiene (--mine)
  context [conversation_id|prefixo]               Composição da janela de contexto ativa (/context)
  report [--workspace <filtro>] [--last 10]       Relatório consolidado de baseline
  models [--workspace <filtro>] [--min-turns 5]   Comparativo Orchestrator vs. Modelo Fixo
  ttl-curve [--model <texto>] [--workspace <filtro>] [--limit <n>]
                                                  Curva empírica de TTL do Prompt Cache
  mine [--sessions <id1,id2>] [--workspace <all|nome>] [--min-turns 5] [--days <N>] [--baseline-t0 <N>] [--domain-path <substr>]
                                                  Mineração empírica de padrões de uso (use mine --help)
  watch [--interval 10] [--limit 5] [--workspace <filtro>] [--sessions <id1,id2>] [--once]
                                                  Radar ao vivo multi-sessão no terminal

Opções:
  --format md|json       Formato de saída (padrão: md)
  --data-dir <caminho>   Sobrescreve o diretório ~/.gemini/antigravity
  --include-subagents    Inclui subtrajetórias no filtro de sessões`);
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
  console.log("| Origem | Caminho | summaries.db | Sessões (.db) |");
  console.log("| :--- | :--- | :---: | ---: |");
  for (const p of probes) {
    console.log(
      `| ${p.source} | \`${p.rootDir}\` | ${p.hasSummariesDb ? "sim" : "não"} | ${p.conversationDbCount} |`,
    );
  }
  const chosen = discoverAntigravityPaths(flags.dataDir);
  const { sessions } = loadSessionSummaries(chosen.summariesDb);
  console.log(`\nSelecionado: \`${chosen.rootDir}\` (${sessions.length} resumos em conversation_summaries.db)`);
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
    const result = runSessionAnalysisWithBreakdown(paths.conversationsDir, summary);
    if (!result) {
      console.error(`Sessão não encontrada ou sem gen_metadata: ${query}`);
      process.exit(1);
    }
    const sessionHygiene = flags.mine
      ? buildSessionHygiene(result.analysis, result.toolSteps, result.breakdown, {
          workspaceUris: summary.workspaceUris,
          baselineT0: flags.baselineT0,
          domainPath: flags.domainPath,
        })
      : undefined;

    if (flags.format === "json") {
      console.log(
        JSON.stringify(
          {
            ...result.analysis,
            contextBreakdown: result.breakdown,
            ...(sessionHygiene ? { sessionHygiene } : {}),
          },
          null,
          2,
        ),
      );
    } else {
      const baseMd = formatSessionInspectMd(result.analysis, result.breakdown);
      console.log(sessionHygiene ? `${baseMd}\n\n${formatSessionHygieneMd(sessionHygiene)}` : baseMd);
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
        sessions: flags.sessions,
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