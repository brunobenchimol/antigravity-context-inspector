import type { AggregateReport, SessionAnalysis, RoutingBucketStats, RoutingComparisonReport } from "../core/analyzer.ts";
import type { ContextBreakdown } from "../core/context-breakdown.ts";
import { resolveSubagentDisplayLabel } from "../core/subagent-labels.ts";
import type { TtlCurveReport, TtlCurveStratum } from "../core/ttl-curve.ts";

const fmtNum = (n: number): string => n.toLocaleString("en-US");
const fmtCompact = (n: number): string => {
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
};
const fmtPct = (r: number): string => `${(r * 100).toFixed(1)}%`;

function formatOutBreakdownCell(total: number, thinking: number, reply: number): string {
  if (total <= 0) return "—";
  return `${fmtCompact(total)} (${fmtCompact(thinking)}/${fmtCompact(reply)})`;
}

function formatInspectOutputHeader(s: SessionAnalysis): string {
  if (s.totalOutput <= 0) return "0 (0 / 0)";
  const thinkPct = fmtPct(s.totalThinking / s.totalOutput);
  return `${fmtNum(s.totalOutput)} (${fmtNum(s.totalThinking)} / ${fmtNum(s.totalReply)} · ${thinkPct} think)`;
}

function sanitizeInjectionTarget(raw: string): string {
  return raw
    .replace(/\r?\n+/g, " ↵ ")
    .replace(/[ \t]{2,}/g, " ")
    .trim()
    .replace(/\|/g, "\\|");
}
const fmtKb = (b: number): string => `${(b / 1024).toFixed(1)} KB`;
const shortId = (id: string): string => id.slice(0, 8);
const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Formats a local epoch timestamp as `DD/MM HH:MM:SS`, or `—` when unavailable. */
export function formatTurnTime(timestampMs: number | null | undefined): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return "—";
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function renderRoutingTable(buckets: RoutingBucketStats[]): string[] {
  const lines = [
    "| Grupo | Sessões | Méd. Turnos | Méd. Pico | Total In | Fresh In | Cache % | Fresh/Turno | Busts (TTL) | Trocas (Cold) | Custo Cold Switch (% Fresh) |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const b of buckets) {
    const coldCol =
      b.totalColdStartSwitches > 0
        ? `${fmtNum(b.coldStartFreshTokens)} (${fmtPct(b.coldStartShareOfFresh)})`
        : "0 (0.0%)";
    lines.push(
      `| ${b.label} | ${b.sessionCount} | ${b.avgTurns} | ${fmtNum(b.avgPeakInput)} | ${fmtNum(b.totalInput)} | ${fmtNum(b.totalFreshInput)} | ${fmtPct(b.weightedCacheHitRatio)} | ${fmtNum(b.avgFreshPerTurn)} | ${b.totalCacheBusts} (${b.totalTtlCacheBusts}) | ${b.totalModelSwitches} (${b.totalColdStartSwitches}) | ${coldCol} |`,
    );
  }
  return lines;
}

export function formatWorkspacesTable(counts: Map<string, number>): string {
  const rows = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const lines = ["| Workspace | Sessões |", "| :--- | ---: |"];
  for (const [ws, count] of rows) {
    lines.push(`| ${ws || "(sem workspace)"} | ${count} |`);
  }
  return lines.join("\n");
}

export function formatContextBreakdownMd(
  b: ContextBreakdown,
  options?: { title?: string; headingLevel?: 1 | 2 },
): string {
  const level = options?.headingLevel ?? 1;
  const h1 = level === 1 ? "#" : "##";
  const h2 = level === 1 ? "##" : "###";
  const titleSuffix = options?.title ? ` — ${options.title}` : "";
  const usedRatio = b.headroom.contextLimit > 0 ? b.currentContextTokens / b.headroom.contextLimit : 0;
  const headroom200k =
    b.headroom.to200kTokens >= 0
      ? `folga de **${fmtNum(b.headroom.to200kTokens)}** até 200k`
      : `excedido em **+${fmtNum(Math.abs(b.headroom.to200kTokens))}** acima de 200k`;
  const modeLabel =
    b.source === "snapshot"
      ? `\`snapshot\` (g${b.genIdx ?? "?"}, calibração ${b.calibrationRatio.toFixed(4)}x)`
      : `\`steps-fallback\` (g${b.genIdx ?? "?"} podado — reconstruído via steps)`;

  const lines: string[] = [
    `${h1} Composição da Janela de Contexto — \`${shortId(b.conversationId)}\`${titleSuffix}`,
    "",
    `Modo: ${modeLabel} | Uso: **${fmtNum(b.currentContextTokens)} / ${fmtNum(b.headroom.contextLimit)}** (${fmtPct(usedRatio)}) | ${headroom200k} | Livre até limite: **${fmtNum(Math.max(0, b.headroom.toContextLimitTokens))}**`,
    "",
    `${h2} Fixed Overhead (${fmtNum(b.fixedOverheadTotal)} tokens — ${fmtPct(b.currentContextTokens > 0 ? b.fixedOverheadTotal / b.currentContextTokens : 0)})`,
    "",
    "| Categoria | Itens | Tokens | % Janela |",
    "| :--- | ---: | ---: | ---: |",
  ];

  if (b.fixedOverhead.length === 0) {
    lines.push("| *(não disponível no snapshot)* | 0 | 0 | 0.0% |");
  } else {
    for (const f of b.fixedOverhead) {
      lines.push(`| ${f.name} | ${f.itemsCount} | ${fmtNum(f.tokens)} | ${fmtPct(f.shareOfContext)} |`);
    }
  }

  lines.push(
    "",
    `${h2} Dynamic Window — Largest First (${fmtNum(b.dynamicTotal)} tokens — ${fmtPct(b.currentContextTokens > 0 ? b.dynamicTotal / b.currentContextTokens : 0)})`,
    "",
    "| Categoria | Blocos | Tokens | % Janela |",
    "| :--- | ---: | ---: | ---: |",
  );

  for (const d of b.dynamicCategories) {
    lines.push(`| ${d.category} | ${fmtNum(d.count)} | ${fmtNum(d.tokens)} | ${fmtPct(d.shareOfContext)} |`);
  }

  if (b.topDuplicateFiles.length > 0) {
    lines.push(
      "",
      `${h2} Top Duplicate File Reads`,
      "",
      "| Arquivo | Leituras | Duplicadas | Tokens Duplicados |",
      "| :--- | ---: | ---: | ---: |",
    );
    for (const dup of b.topDuplicateFiles) {
      const safePath = dup.path.replace(/\|/g, "\\|");
      lines.push(
        `| \`${safePath}\` | ${dup.reads} | ${dup.duplicateReads} | ${fmtNum(dup.duplicateTokens)} |`,
      );
    }
  }

  return lines.join("\n");
}

function formatInspectModelHeader(s: SessionAnalysis): string {
  if (s.turnCount === 0 || !s.primaryModel) return "— (0 turns)";
  if (s.models.length > 1) {
    return `${s.primaryModel} (todos: ${s.models.join(", ")})`;
  }
  const modelIds = [
    ...new Set(s.turns.map((t) => t.modelId).filter((m): m is string => Boolean(m))),
  ];
  if (modelIds.length === 1 && modelIds[0] !== s.primaryModel) {
    return `${s.primaryModel} (\`${modelIds[0]}\`)`;
  }
  return s.primaryModel;
}

export interface SessionInspectHeaderMeta {
  taskTitle?: string | null;
  agentName?: string | null;
  subagentType?: string | null;
}

export function formatSessionInspectMd(
  s: SessionAnalysis,
  breakdown?: ContextBreakdown,
  meta?: SessionInspectHeaderMeta,
): string {
  const headerTitle = resolveSubagentDisplayLabel({
    conversationId: s.conversationId,
    title: s.title,
    taskTitle: meta?.taskTitle,
    agentName: meta?.agentName,
    subagentType: meta?.subagentType,
    fallback: s.title || "(sem título)",
  });
  const lines: string[] = [
    `# Sessão \`${shortId(s.conversationId)}\` — ${headerTitle}`,
    "",
    `| Métrica | Valor |`,
    `| :--- | ---: |`,
    `| Modelo | ${formatInspectModelHeader(s)} |`,
    `| Turnos (\`gen_metadata\`) | ${s.turnCount} |`,
    `| Turno 0 Fresh Input (Overhead Fixo) | ${fmtNum(s.turn0FreshInput)} (est. ${fmtNum(s.turn0EstimatedContext)}, gap ${fmtNum(s.turn0OverheadGap)}) |`,
    `| Pico de Contexto | ${fmtNum(s.peakInputTokens)} |`,
    `| Total Input (Fresh / Cache) | ${fmtNum(s.totalInput)} (${fmtNum(s.totalFreshInput)} / ${fmtNum(s.totalCacheRead)}) |`,
    `| Cache Hit Ratio | ${fmtPct(s.cacheHitRatio)} |`,
    `| Cache Busts (idle ≥ 5m) | ${s.cacheBustCount} (${s.ttlCacheBustCount}) |`,
    `| Compactações / Turnos >200k | ${s.compactionCount} / ${s.longContextTurns} |`,
    `| Output (Thinking / Reply) | ${formatInspectOutputHeader(s)} |`,
    "",
    "## Pareto por Ferramenta (Custo Quadrático Estimado)",
    "",
    "| Ferramenta | Chamadas | Erros | Retorno | Δ Input Atribuído | Custo Quadrático (AUC) |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  ];

  for (const p of s.toolPareto) {
    lines.push(
      `| \`${p.toolName}\` | ${p.calls} | ${p.errors} | ${fmtKb(p.totalResultBytes)} | ${fmtNum(p.attributedDeltaTokens)} | ${fmtNum(p.quadraticTokenCost)} |`,
    );
  }

  lines.push(
    "",
    "## Top 10 Maiores Injeções (Área sob a Curva)",
    "",
    "| Turno | Ferramenta | Alvo | Retorno | Δ Tokens | Turnos Rest. | Custo Quadrático |",
    "| ---: | :--- | :--- | ---: | ---: | ---: | ---: |",
  );

  for (const h of s.topInjections.slice(0, 10)) {
    const spill = h.spilledToDisk ? " [spill]" : "";
    lines.push(
      `| ${h.genIdx} | \`${h.toolName}\` | \`${sanitizeInjectionTarget(h.target)}\`${spill} | ${fmtKb(h.resultBytes)} | +${fmtNum(h.attributedDeltaTokens)} | ${h.remainingTurns} | ${fmtNum(h.quadraticTokenCost)} |`,
    );
  }

  lines.push(
    "",
    "## Eventos Relevantes na Curva (Cache Busts / Compactações / Troca de Modelo)",
    "",
    "| Turno | Time | Evento | Fresh In | Cache Read | Total In | Δ In | Out (Thk/Rep) | Gap | Modelo |",
    "| ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  );

  const notable = s.turns.filter((t) => t.event !== "NORMAL" || t.genIdx === 0);
  for (const t of notable) {
    const gapStr = t.gapFromPrevMs !== null ? `${Math.round(t.gapFromPrevMs / 1000)}s` : "-";
    const outCol = formatOutBreakdownCell(t.totalOutputTokens, t.thinkingTokens, t.replyTokens);
    lines.push(
      `| ${t.genIdx} | ${formatTurnTime(t.timestampMs)} | ${t.event} | ${fmtNum(t.freshInputTokens)} | ${fmtNum(t.cacheReadTokens)} | ${fmtNum(t.totalInputTokens)} | ${t.deltaInputTokens >= 0 ? "+" : ""}${fmtNum(t.deltaInputTokens)} | ${outCol} | ${gapStr} | ${t.modelLabel} |`,
    );
  }
  if (notable.some((t) => t.event === "CACHE_BUST" || t.event === "CACHE_BUST_IDLE")) {
    lines.push(
      "",
      "> *Nota: O protocolo não informa a causa do cache miss (pode ser mutação de prefixo, eviction/réplica ou ociosidade); o corte de 5 min em `CACHE_BUST_IDLE` é apenas referência empírica.*",
    );
  }

  if (breakdown) {
    lines.push("", formatContextBreakdownMd(breakdown, { headingLevel: 2 }));
  }

  return lines.join("\n");
}

export function formatAggregateReportMd(r: AggregateReport): string {
  const lines: string[] = [
    `# Baseline Forense — Workspace \`${r.workspaceFilter || "ALL"}\` (${r.sessionCount} sessões)`,
    "",
    "| Indicador Consolidado | Valor |",
    "| :--- | ---: |",
    `| Turnos totais | ${fmtNum(r.totalTurns)} |`,
    `| Total Input (Fresh / Cache) | ${fmtNum(r.totalInput)} (${fmtNum(r.totalFreshInput)} / ${fmtNum(r.totalCacheRead)}) |`,
    `| Cache Hit Ratio Ponderado | ${fmtPct(r.weightedCacheHitRatio)} |`,
    `| Média Turno 0 Fresh Input | ${fmtNum(r.avgTurn0FreshInput)} |`,
    `| Média Pico de Contexto | ${fmtNum(r.avgPeakInput)} |`,
    `| Cache Busts Totais (idle ≥ 5m) | ${r.totalCacheBusts} (${r.totalTtlCacheBusts}) |`,
    `| Compactações / Turnos >200k | ${r.totalCompactions} / ${r.totalLongContextTurns} |`,
    "",
    "## Sessões Analisadas",
    "",
    "| ID | Data | Turnos | T0 Fresh | Pico | Total In | Cache % | Busts (≥5m idle) | Comp. | >200k | Título |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  ];

  for (const s of r.sessions) {
    lines.push(
      `| \`${shortId(s.conversationId)}\` | ${s.lastModifiedTime.slice(0, 10)} | ${s.turnCount} | ${fmtNum(s.turn0FreshInput)} | ${fmtNum(s.peakInputTokens)} | ${fmtNum(s.totalInput)} | ${fmtPct(s.cacheHitRatio)} | ${s.cacheBustCount} (${s.ttlCacheBustCount}) | ${s.compactionCount} | ${s.longContextTurns} | ${s.title.slice(0, 42).replace(/\|/g, "\\|")} |`,
    );
  }

  lines.push(
    "",
    "## Pareto Global por Ferramenta (Custo Quadrático)",
    "",
    "| Ferramenta | Chamadas | Erros | Retorno | Δ Input Atribuído | Custo Quadrático (AUC) |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const p of r.globalToolPareto) {
    lines.push(
      `| \`${p.toolName}\` | ${p.calls} | ${p.errors} | ${fmtKb(p.totalResultBytes)} | ${fmtNum(p.attributedDeltaTokens)} | ${fmtNum(p.quadraticTokenCost)} |`,
    );
  }

  lines.push(
    "",
    "## Top 10 Injeções Globais",
    "",
    "| Sessão | Turno | Ferramenta | Alvo | Δ Tokens | Turnos Rest. | Custo Quadrático |",
    "| :--- | ---: | :--- | :--- | ---: | ---: | ---: |",
  );

  for (const h of r.globalTopInjections.slice(0, 10)) {
    lines.push(
      `| \`${shortId(h.conversationId)}\` | ${h.genIdx} | \`${h.toolName}\` | \`${sanitizeInjectionTarget(h.target)}\` | +${fmtNum(h.attributedDeltaTokens)} | ${h.remainingTurns} | ${fmtNum(h.quadraticTokenCost)} |`,
    );
  }

  return lines.join("\n");
}

export function formatRoutingComparisonMd(r: RoutingComparisonReport): string {
  const lines: string[] = [
    `# Comparativo Orchestrator vs. Modelo Fixo — Workspace \`${r.workspaceFilter || "ALL"}\``,
    "",
    `Sessões varridas: **${r.scannedSessions}** | Incluídas (≥ ${r.minTurns} turnos): **${r.includedSessions}** | Descartadas (< ${r.minTurns} turnos): **${r.excludedShortSessions}**`,
    "",
    "## Visão Geral",
    "",
    ...renderRoutingTable(r.summaryBuckets),
    "",
    "## Comparativo Pareado por Faixa de Contexto (< 200k vs. ≥ 200k)",
    "",
    ...renderRoutingTable(r.peakMatchedBuckets),
    "",
    "## Quebra por Modelo Fixo",
    "",
    ...renderRoutingTable(r.fixedModelBreakdown),
  ];
  return lines.join("\n");
}

function renderTtlStratumTable(stratum: TtlCurveStratum, subtitle: string): string[] {
  const lines = [
    `## ${stratum.label}`,
    "",
    `${subtitle} — Transições: **${fmtNum(stratum.totalTransitions)}** | Sessões únicas: **${fmtNum(stratum.uniqueSessions)}**`,
    "",
    "| Bucket | Janela | N | Sessões | Hits | Partials | Misses | Hit Rate | Mediana Ret. | Amostra |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  ];

  for (const b of stratum.buckets) {
    const hitRateStr = b.transitions > 0 ? fmtPct(b.hitRate) : "-";
    const medianStr = b.transitions > 0 ? fmtPct(b.medianRetention) : "-";
    const sampleNote = b.lowSample ? "[low sample]" : "ok";
    lines.push(
      `| \`${b.bucket}\` | ${b.rangeLabel} | ${fmtNum(b.transitions)} | ${fmtNum(b.uniqueSessions)} | ${fmtNum(b.hits)} | ${fmtNum(b.partials)} | ${fmtNum(b.misses)} | ${hitRateStr} | ${medianStr} | ${sampleNote} |`,
    );
  }
  return lines;
}

export function formatTtlCurveMd(r: TtlCurveReport): string {
  const ex = r.excludedCounts;
  const totalExcluded =
    ex.modelSwitch +
    ex.modelFilterMismatch +
    ex.belowMinPrevTokens +
    ex.compactionOrTruncation +
    ex.invalidGap;

  const lines: string[] = [
    `# Curva Empírica de TTL do Prompt Cache`,
    "",
    `Workspace: \`${r.workspaceFilter}\` | Modelo: \`${r.modelFilter}\` | Prefixo mín.: **${fmtNum(r.minPrevTokens)}** tokens | Limiar low sample: **N < ${r.lowSampleThreshold}**`,
    `Sessões varridas: **${fmtNum(r.scannedSessions)}** | Sessões com transições limpas: **${fmtNum(r.sessionsWithTransitions)}** | Transições limpas: **${fmtNum(r.totalTransitions)}** | Descartadas: **${fmtNum(totalExcluded)}** (switch=${fmtNum(ex.modelSwitch)}, filtro_modelo=${fmtNum(ex.modelFilterMismatch)}, prefixo<min=${fmtNum(ex.belowMinPrevTokens)}, compact/trunc=${fmtNum(ex.compactionOrTruncation)}, gap_inválido=${fmtNum(ex.invalidGap)})`,
    "",
    ...renderTtlStratumTable(r.under200k, "Decaimento temporal puro"),
    "",
    ...renderTtlStratumTable(r.atOrAbove200k, "Tempo + pressão de eviction"),
  ];

  return lines.join("\n");
}