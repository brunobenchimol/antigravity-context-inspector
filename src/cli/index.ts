#!/usr/bin/env bun
import { aggregateSessions, analyzeSession, compareRoutingModes, type SessionAnalysis } from "../core/analyzer.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import { parseToolStep } from "../core/steps.ts";
import { analyzeTtlCurve } from "../core/ttl-curve.ts";
import { loadConversationRaw, loadSessionSummaries } from "../storage/bun-sqlite.ts";
import { discoverAntigravityPaths, probeAntigravityCandidates } from "../storage/discovery.ts";
import type { SessionSummary } from "../storage/driver.ts";
import {
  formatAggregateReportMd,
  formatSessionInspectMd,
  formatWorkspacesTable,
  formatRoutingComparisonMd,
  formatTtlCurveMd,
} from "./formatters.ts";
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
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--workspace" && argv[i + 1]) {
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

function runSessionAnalysis(
  conversationsDir: string,
  summary: SessionSummary,
): SessionAnalysis | null {
  const raw = loadConversationRaw(conversationsDir, summary.conversationId);
  if (!raw || raw.genRows.length === 0) return null;

  const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
  const toolSteps = raw.stepRows
    .map((r) => parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload))
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return analyzeSession(
    {
      conversationId: summary.conversationId,
      title: summary.title,
      lastModifiedTime: summary.lastModifiedTime,
    },
    genTurns,
    toolSteps,
  );
}

export interface SessionScanResult {
  analyses: SessionAnalysis[];
  attempted: number;
  skippedEmpty: number;
  skippedErrors: number;
  failedConversationIds: string[];
}

/**
 * Scans matched sessions wrapping each DB read/parse in an individual try/catch
 * so corrupted or transient `.db` files are counted and skipped instead of aborting.
 */
export function scanSessionsResilient(
  conversationsDir: string,
  matchedSessions: SessionSummary[],
  limit?: number,
  analyzeOne: (dir: string, summary: SessionSummary) => SessionAnalysis | null = runSessionAnalysis,
): SessionScanResult {
  const maxSessions = limit ?? matchedSessions.length;
  const analyses: SessionAnalysis[] = [];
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
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(`Uso: agy-ctx <comando> [opções]

Comandos:
  workspaces                                      Lista workspaces e quantidade de sessões
  sessions [--workspace <filtro>] [--last 10]     Lista sessões filtradas com resumo de tokens
  inspect <conversation_id|prefixo>               Curva detalhada e Pareto de uma sessão
  report [--workspace <filtro>] [--last 10]       Relatório consolidado de baseline
  models [--workspace <filtro>] [--min-turns 5]   Comparativo Orchestrator vs. Modelo Fixo
  ttl-curve [--model <texto>] [--workspace <filtro>] [--limit <n>]
                                                  Curva empírica de TTL do Prompt Cache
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

  if (cmd === "inspect") {
    const query = positional[0];
    if (!query) {
      console.error("Informe o conversation_id (ou prefixo) para inspecionar.");
      process.exit(1);
    }
    const target = sessions.find((s) => s.conversationId.startsWith(query));
    const summary: SessionSummary = target ?? {
      conversationId: query,
      title: "(direto do .db)",
      stepCount: 0,
      lastModifiedTime: "",
      workspaceUris: [],
      parentConversationId: "",
    };
    const analysis = runSessionAnalysis(paths.conversationsDir, summary);
    if (!analysis) {
      console.error(`Sessão não encontrada ou sem gen_metadata: ${query}`);
      process.exit(1);
    }
    console.log(
      flags.format === "json" ? JSON.stringify(analysis, null, 2) : formatSessionInspectMd(analysis),
    );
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