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
import { parseToolStep, type ToolStepRecord } from "../core/steps.ts";
import { loadConversationRaw, statDbSignature } from "../storage/bun-sqlite.ts";
import type { SessionSummary } from "../storage/driver.ts";

const fmtNum = (n: number): string => n.toLocaleString("en-US");
const fmtPct = (r: number): string => `${(r * 100).toFixed(1)}%`;
const escMd = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const fmtDateShort = (iso: string | null): string => (iso ? iso.slice(0, 10) : "—");
const shortId = (id: string): string => id.slice(0, 8);

export function formatMineHelp(): string {
  return `Uso: agy-ctx mine [opções]

Mineração empírica offline de padrões de uso (ociosidade de prefixo/MCP, comandos,
co-edições, Passo 0 e placar de leituras na janela ativa).

Opções:
  --sessions <id1,id2,...>   Filtra IDs/prefixos específicos diretamente (ignora --days e --min-turns)
  --workspace <all|nome>     Filtro case-insensitive por workspace (padrão: all)
  --min-turns <N>            Mínimo de turnos gen_metadata por sessão (padrão: 5)
  --days <N>                 Filtra sessões modificadas nos últimos N dias
  --baseline-t0 <N>          Sobrescreve o baseline T0 Fresh (padrão: mediana NO_WORKSPACE >=3 ou 19,822)
  --domain-path <substr>     Habilita bit HAS_DOMAIN_PATH para arquivos contendo <substr>
  --include-subagents        Inclui subtrajetórias com parentConversationId
  --data-dir <caminho>       Sobrescreve o diretório ~/.gemini/antigravity
  --format md|json           Formato de saída (padrão: md)
  -h, --help                 Exibe esta ajuda sem varrer a base`;
}

function formatFilteredSessionsCell(r: MineReport): string {
  const list = r.header.filteredSessions;
  if (list.length === 0) return "—";
  if (list.length <= 15) {
    return list
      .map((s) => `\`${shortId(s.conversationId)}\` (${escMd(s.title.slice(0, 40))})`)
      .join("; ");
  }
  const sample = list.slice(0, 6).map((s) => `\`${shortId(s.conversationId)}\``).join(", ");
  return `${fmtNum(list.length)} sessões (amostra: ${sample}, ...)`;
}

export function formatMineReportMd(r: MineReport): string {
  const h = r.header;
  const period =
    h.periodStartIso && h.periodEndIso
      ? `${fmtDateShort(h.periodStartIso)} → ${fmtDateShort(h.periodEndIso)}`
      : "—";

  const lines: string[] = [
    "# Relatório de Mineração Empírica (`mine`)",
    "",
    "| Métrica | Valor |",
    "| :--- | :--- |",
    `| Sessões válidas | ${fmtNum(h.validSessions)} (${fmtNum(h.validTurns)} turnos) |`,
    `| Sessões filtradas | ${formatFilteredSessionsCell(r)} |`,
    `| Descartadas (<min-turns) | ${fmtNum(h.discardedLowTurns)} |`,
    `| Subagentes ignorados | ${fmtNum(h.subagentsIgnored)} |`,
    `| Ilegíveis (\`skippedErrors\`) | ${fmtNum(h.skippedErrors)} |`,
    `| Período | ${period} |`,
    `| Baseline T0 | ${fmtNum(h.baselineT0)} (\`${h.baselineOrigin}\`) |`,
    `| Tempo de execução | ${fmtNum(h.elapsedMs)} ms |`,
    "",
    "## Tabela 1 — Matriz de Ociosidade de Tools & Imposto Estimado de Prefixo",
    "",
    "| Workspace | Perfil | Sessões | Turnos | T0 Médio | % MCP=0 | Busts | Δ T0 Ocioso (Fresh Est.) | Δ T0 Ocioso (Cache Est.) |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];

  let sumSessions = 0;
  let sumTurns = 0;
  let sumBusts = 0;
  let sumIdleFresh = 0;
  let sumIdleCache = 0;

  if (r.idleTaxMatrix.length === 0) {
    lines.push("| *(nenhuma sessão válida)* | — | 0 | 0 | 0 | 0.0% | 0 | 0 | 0 |");
  } else {
    for (const row of r.idleTaxMatrix) {
      sumSessions += row.sessions;
      sumTurns += row.turns;
      sumBusts += row.busts;
      sumIdleFresh += row.idleFreshEst;
      sumIdleCache += row.idleCacheEst;
      lines.push(
        `| ${escMd(row.workspaceLabel)} | \`${row.profile}\` | ${fmtNum(row.sessions)} | ${fmtNum(row.turns)} | ${fmtNum(row.avgT0Fresh)} | ${fmtPct(row.pctMcpZero)} | ${fmtNum(row.busts)} | ${fmtNum(row.idleFreshEst)} | ${fmtNum(row.idleCacheEst)} |`,
      );
    }
    lines.push(
      `| **Total** | — | **${fmtNum(sumSessions)}** | **${fmtNum(sumTurns)}** | — | — | **${fmtNum(sumBusts)}** | **${fmtNum(sumIdleFresh)}** | **${fmtNum(sumIdleCache)}** |`,
    );
  }

  lines.push(
    "",
    "> **Nota:** `Δ T0 Ocioso` é um limite superior estimado sobre o baseline (`max(0, T0 - Baseline)` nas sessões com `MCP = 0`); pode incluir `Rules`/`Skills` além de schemas MCP.",
    "",
    "## Tabela 2 — Top 20 Comandos Normalizados (`run_command`)",
    "",
    "| Comando Normalizado | Sessões | Chamadas | Erros | Δ Tokens Total | AUC Total |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  );

  if (r.topCommands.length === 0) {
    lines.push("| *(nenhum comando registrado)* | 0 | 0 | 0 | 0 | 0 |");
  } else {
    for (const c of r.topCommands) {
      lines.push(
        `| \`${escMd(c.command)}\` | ${fmtNum(c.sessions)} | ${fmtNum(c.calls)} | ${fmtNum(c.errors)} | ${fmtNum(c.deltaTokensTotal)} | ${fmtNum(c.aucTotal)} |`,
      );
    }
  }

  const chainNote = r.chainMinSessionsThreshold <= 1 ? "≥ 1 sessão, ≥ 2 ocorr." : "≥ 3 sessões";
  lines.push(
    "",
    `### Subtabela 2B — Cadeias Repetitivas de Comandos (${chainNote})`,
    "",
    "| Cadeia (Consecutivos Colapsados) | Tipo | Sessões | Ocorrências |",
    "| :--- | :--- | ---: | ---: |",
  );

  if (r.topCommandChains.length === 0) {
    lines.push(`| *(nenhuma cadeia recorrente em ${chainNote})* | — | 0 | 0 |`);
  } else {
    for (const ch of r.topCommandChains) {
      lines.push(`| \`${escMd(ch.chain)}\` | ${ch.kind} | ${fmtNum(ch.sessions)} | ${fmtNum(ch.occurrences)} |`);
    }
  }

  const pairThresholdNote =
    r.coEditMinSessionsThreshold === 1
      ? " *(≥ 1 sessão)*"
      : r.coEditMinSessionsThreshold < 3
        ? " *(fallback ≥ 2 sessões)*"
        : " *(≥ 3 sessões)*";

  lines.push(
    "",
    `## Tabela 3 — Top 15 Pares de Arquivos Co-Editados (\`edit_file\` + \`write_file\`)${pairThresholdNote}`,
    "",
    "| Workspace | Par Co-Editado (A + B) | Sessões | % Workspace | Calls (Edit+Write) | Turnos Méd. |",
    "| :--- | :--- | ---: | ---: | ---: | ---: |",
  );

  if (r.coEditedPairs.length === 0) {
    lines.push("| *(nenhum par recorrente encontrado)* | — | 0 | 0.0% | 0 | 0 |");
  } else {
    for (const p of r.coEditedPairs) {
      const pairLabel = `\`${escMd(p.fileA)}\` + \`${escMd(p.fileB)}\``;
      lines.push(
        `| ${escMd(p.workspaceLabel)} | ${pairLabel} | ${fmtNum(p.sessions)} | ${fmtPct(p.pctWorkspace)} | ${fmtNum(p.calls)} | ${p.avgTurns.toFixed(1)} |`,
      );
    }
  }

  lines.push(
    "",
    "## Tabela 4 — Raio-X de Passo 0 & Subagentes",
    "",
    "### Bloco 4A — Passo 0 (`T1–T3` = `turnIndex 1..3`) & Subagentes por Workspace",
    "",
    "| Workspace | Sessões | Com `invoke_subagent` | Sonda Implícita T1–T3 | Subagent Δ Méd. | Early Read AUC |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  );

  if (r.earlyProbeByWorkspace.length === 0) {
    lines.push("| *(nenhum workspace válido)* | 0 | 0 | 0 | 0 | 0 |");
  } else {
    for (const w of r.earlyProbeByWorkspace) {
      const subCol = `${fmtNum(w.withSubagentSessions)} (${fmtPct(w.withSubagentSessions / Math.max(1, w.sessions))})`;
      const probeCol = `${fmtNum(w.implicitProbeSessions)} (${fmtPct(w.implicitProbeSessions / Math.max(1, w.sessions))})`;
      lines.push(
        `| ${escMd(w.workspaceLabel)} | ${fmtNum(w.sessions)} | ${subCol} | ${probeCol} | ${fmtNum(w.subagentAvgDelta)} | ${fmtNum(w.earlyReadAuc)} |`,
      );
    }
  }

  lines.push(
    "",
    "### Bloco 4B — Top 15 Arquivos Lidos no Passo 0 (`turnIndex` 1..3)",
    "",
    "| Workspace | Arquivo (Relativo) | Sessões | Leituras (T1–T3) | Δ Tokens Méd. | AUC Total (T1–T3) |",
    "| :--- | :--- | ---: | ---: | ---: | ---: |",
  );

  if (r.topEarlyReads.length === 0) {
    lines.push("| *(nenhuma leitura T1–T3 registrada)* | — | 0 | 0 | 0 | 0 |");
  } else {
    for (const f of r.topEarlyReads) {
      lines.push(
        `| ${escMd(f.workspaceLabel)} | \`${escMd(f.filePath)}\` | ${fmtNum(f.sessions)} | ${fmtNum(f.readsT1T3)} | ${fmtNum(f.avgDeltaTokens)} | ${fmtNum(f.aucTotalT1T3)} |`,
      );
    }
  }

  const truncatedScores = r.sessionScores.length > 20;
  const shownScores = truncatedScores ? r.sessionScores.slice(0, 15) : r.sessionScores;
  const scoreNote = truncatedScores
    ? ` *(Top 15 de ${fmtNum(r.sessionScores.length)} por Reads Duplicados)*`
    : "";

  lines.push(
    "",
    `## Tabela 5 — Placar por Sessão (Janela Ativa & Releituras)${scoreNote}`,
    "",
    "| Session | Workspace | Perfil | Turnos | T0 Fresh | Ctx Atual | Reads Únicos | Reads Duplicados | Top Duplicado |",
    "| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | :--- |",
  );

  if (shownScores.length === 0) {
    lines.push("| *(nenhuma sessão válida)* | — | — | 0 | 0 | 0 | 0 · 0 (0.0%) | 0 · 0 (0.0%) | — |");
  } else {
    for (const s of shownScores) {
      const sessLabel = `\`${shortId(s.conversationId)}\` ${escMd(s.title.slice(0, 28))}`;
      const uniqCol = `${fmtNum(s.uniqueReadsCount)} · ${fmtNum(s.uniqueReadsTokens)} (${fmtPct(s.uniqueShareOfContext)})`;
      const dupCol = `${fmtNum(s.duplicateReadsCount)} · ${fmtNum(s.duplicateReadsTokens)} (${fmtPct(s.duplicateShareOfContext)})`;
      const topDupCol = s.topDuplicatePath
        ? `\`${escMd(s.topDuplicatePath)}\` (${s.topDuplicateReads}x · ${fmtNum(s.topDuplicateTokens)})`
        : "—";
      lines.push(
        `| ${sessLabel} | ${escMd(s.workspaceLabel)} | \`${s.profile}\` | ${fmtNum(s.turns)} | ${fmtNum(s.t0Fresh)} | ${fmtNum(s.currentContextTokens)} | ${uniqCol} | ${dupCol} | ${topDupCol} |`,
      );
    }

    if (truncatedScores) {
      let totTurns = 0;
      let totUniqCnt = 0;
      let totUniqTok = 0;
      let totDupCnt = 0;
      let totDupTok = 0;
      for (const s of r.sessionScores) {
        totTurns += s.turns;
        totUniqCnt += s.uniqueReadsCount;
        totUniqTok += s.uniqueReadsTokens;
        totDupCnt += s.duplicateReadsCount;
        totDupTok += s.duplicateReadsTokens;
      }
      lines.push(
        `| **Total (${fmtNum(r.sessionScores.length)} sessões)** | — | — | **${fmtNum(totTurns)}** | — | — | **${fmtNum(totUniqCnt)} · ${fmtNum(totUniqTok)}** | **${fmtNum(totDupCnt)} · ${fmtNum(totDupTok)}** | — |`,
      );
    }
  }

  return lines.join("\n");
}

export interface MineCliArgs {
  workspace: string;
  minTurns: number;
  days?: number;
  baselineT0?: number;
  domainPath?: string;
  includeSubagents: boolean;
  sessions?: string[];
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
): MineSessionInput | null {
  const raw = loadConversationRaw(conversationsDir, summary.conversationId, { includeLastGenBlob: true });
  if (!raw || raw.genRows.length === 0) return null;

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

  const chosen = selectLatestSnapshotBlob(raw.genRows);
  const chosenTurn = chosen ? genTurns.find((g) => g.genIdx === chosen.idx) : genTurns[genTurns.length - 1];
  const contextBreakdown = analyzeContextBreakdown({
    analysis,
    lastGenBlob: chosen?.data ?? raw.lastGenBlob,
    steps,
    genIdx: chosen?.idx ?? chosenTurn?.genIdx ?? null,
    contextLimitTokens: chosenTurn?.contextLimitTokens,
  });

  return { summary, analysis, toolSteps, contextBreakdown };
}

function resolveSessionSummariesForIds(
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
  const cutoffMs =
    !hasSessionFilter && typeof args.days === "number" && args.days > 0
      ? t0Ms - args.days * 86_400_000
      : null;

  const candidates = hasSessionFilter
    ? resolveSessionSummariesForIds(conversationsDir, allSummaries, sessionQueries)
    : allSummaries;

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
    if (!args.includeSubagents && s.parentConversationId) {
      subagentsIgnored += 1;
      continue;
    }
    matched.push(s);
  }

  const scan = scanFn(conversationsDir, matched, undefined, loadMineSessionInput);
  const elapsedMs = Math.max(0, Date.now() - t0Ms);
  return minePatterns(scan.analyses, {
    workspaceFilter: args.workspace || "all",
    minTurns: args.minTurns,
    days: args.days,
    baselineT0Override: args.baselineT0,
    domainPath: args.domainPath,
    includeSubagents: args.includeSubagents,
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
