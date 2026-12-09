import { analyzeSession } from "../core/analyzer.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import { minePatterns, type MineReport, type MineSessionInput } from "../core/mine.ts";
import { parseToolStep, type ToolStepRecord } from "../core/steps.ts";
import { loadConversationRaw } from "../storage/bun-sqlite.ts";
import type { SessionSummary } from "../storage/driver.ts";

const fmtNum = (n: number): string => n.toLocaleString("en-US");
const fmtPct = (r: number): string => `${(r * 100).toFixed(1)}%`;
const escMd = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const fmtDateShort = (iso: string | null): string => (iso ? iso.slice(0, 10) : "—");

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

  lines.push(
    "",
    "### Subtabela 2B — Cadeias Repetitivas de Comandos (≥ 3 sessões)",
    "",
    "| Cadeia (Consecutivos Colapsados) | Tipo | Sessões | Ocorrências |",
    "| :--- | :--- | ---: | ---: |",
  );

  if (r.topCommandChains.length === 0) {
    lines.push("| *(nenhuma cadeia recorrente em ≥ 3 sessões)* | — | 0 | 0 |");
  } else {
    for (const ch of r.topCommandChains) {
      lines.push(`| \`${escMd(ch.chain)}\` | ${ch.kind} | ${fmtNum(ch.sessions)} | ${fmtNum(ch.occurrences)} |`);
    }
  }

  const pairThresholdNote =
    r.coEditMinSessionsThreshold < 3 ? " *(fallback ≥ 2 sessões)*" : " *(≥ 3 sessões)*";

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

  return lines.join("\n");
}

export interface MineCliArgs {
  workspace: string;
  minTurns: number;
  days?: number;
  baselineT0?: number;
  domainPath?: string;
  includeSubagents: boolean;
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
  const raw = loadConversationRaw(conversationsDir, summary.conversationId);
  if (!raw || raw.genRows.length === 0) return null;

  const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
  const toolSteps: ToolStepRecord[] = [];
  for (const r of raw.stepRows) {
    const toolStep = parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload);
    if (toolStep) toolSteps.push(toolStep);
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
  return { summary, analysis, toolSteps };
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
  const cutoffMs =
    typeof args.days === "number" && args.days > 0 ? t0Ms - args.days * 86_400_000 : null;

  let subagentsIgnored = 0;
  const matched: SessionSummary[] = [];
  const noWorkspaceSummaries: SessionSummary[] = [];

  for (const s of allSummaries) {
    if (!args.includeSubagents && s.parentConversationId) {
      subagentsIgnored += 1;
      continue;
    }
    if (s.workspaceUris.length === 0) {
      noWorkspaceSummaries.push(s);
    }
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
    matched.push(s);
  }

  const scan = scanFn(conversationsDir, matched, undefined, loadMineSessionInput);

  let baselineCandidates: MineSessionInput[] | undefined;
  if (!args.baselineT0 && hasWorkspaceFilter && needle !== "no_workspace" && noWorkspaceSummaries.length > 0) {
    const baseScan = scanFn(conversationsDir, noWorkspaceSummaries, undefined, loadMineSessionInput);
    baselineCandidates = baseScan.analyses;
  }

  const elapsedMs = Math.max(0, Date.now() - t0Ms);
  return minePatterns(scan.analyses, {
    workspaceFilter: args.workspace || "all",
    minTurns: args.minTurns,
    days: args.days,
    baselineT0Override: args.baselineT0,
    domainPath: args.domainPath,
    includeSubagents: args.includeSubagents,
    nowMs: t0Ms,
    baselineCandidates,
    externalCounts: {
      subagentsIgnored,
      skippedErrors: scan.skippedErrors,
      skippedEmpty: scan.skippedEmpty,
    },
    elapsedMs,
  });
}
