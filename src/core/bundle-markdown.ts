import {
  BUNDLE_JSON_FILE_NAME,
  OVERVIEW_FILE_NAME,
  type BundleDocument,
  type BundleFileEntry,
  type BundleSessionEntry,
} from "./bundle.ts";

export interface RenderedBundleFile {
  name: string;
  content: string;
  bytes: number;
}

const encoder = new TextEncoder();
const fmtNum = (n: number): string => n.toLocaleString("en-US");
const fmtPct = (r: number): string => `${(r * 100).toFixed(1)}%`;
const fmtKb = (b: number): string => `${(b / 1024).toFixed(1)} KB`;
const escMd = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n+/g, " ↵ ").trim();
const pad2 = (n: number): string => String(n).padStart(2, "0");

function fmtDuration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins < 60) return `${mins}m${pad2(secs)}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h${pad2(mins % 60)}m${pad2(secs)}s`;
}

function fmtTurnTime(timestampMs: number | null | undefined): string {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "—";
  }
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return "—";
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtWindow(startMs: number | null, endMs: number | null, durationMs: number | null): string {
  if (startMs === null && endMs === null) return "—";
  const s = startMs !== null ? fmtTurnTime(startMs) : "?";
  const e = endMs !== null ? fmtTurnTime(endMs) : "?";
  const dur = durationMs !== null ? ` (${fmtDuration(durationMs)})` : "";
  return `${s} → ${e}${dur}`;
}

function fmtOut(total: number, thinking: number, reply: number): string {
  return total <= 0
    ? "0 (0 / 0)"
    : `${fmtNum(total)} (${fmtNum(thinking)} / ${fmtNum(reply)} · ${fmtPct(thinking / total)} think)`;
}

function fmtGap(gapMs: number | null): string {
  return gapMs !== null ? `${Math.round(gapMs / 1000)}s` : "-";
}

function fmtBadges(badges: Array<{ code: string; severity: string }>): string {
  return badges.length === 0 ? "OK" : badges.map((b) => `${b.severity}:${b.code}`).join(", ");
}

function formatModel(primary: string | null, models: readonly string[], turns: number): string {
  if (turns === 0 || !primary) return "— (0 turns)";
  return models.length > 1 ? `${primary} (todos: ${models.join(", ")})` : primary;
}

function formatToolsCell(tools: BundleSessionEntry["analysis"]["turns"][number]["precedingTools"]): string {
  if (tools.length === 0) return "—";
  return tools
    .map((pt) => `${pt.toolName}${(pt.isError ?? (pt.hasError || pt.status === 4 || pt.status === 7)) ? "!" : ""}`)
    .join(", ");
}

function hasAnyToolError(tools: BundleSessionEntry["analysis"]["turns"][number]["precedingTools"]): boolean {
  return tools.some((pt) => pt.isError ?? (pt.hasError || pt.status === 4 || pt.status === 7));
}

function renderTurnRows(
  turns: BundleSessionEntry["analysis"]["turns"],
  includeTools: boolean,
): string[] {
  const out: string[] = [
    includeTools
      ? "| Turno | Time | Evento | Fresh In | Cache Read | Total In | Δ In | Out (Thk/Rep) | Gap | Modelo | Tools |"
      : "| Turno | Time | Evento | Fresh In | Cache Read | Total In | Δ In | Out (Thk/Rep) | Gap | Modelo |",
    includeTools
      ? "| ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- | :--- |"
      : "| ---: | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  ];
  for (const t of turns) {
    const delta = `${t.deltaInputTokens >= 0 ? "+" : ""}${fmtNum(t.deltaInputTokens)}`;
    const base = `| ${t.genIdx} | ${fmtTurnTime(t.timestampMs)} | ${t.event} | ${fmtNum(t.freshInputTokens)} | ${fmtNum(t.cacheReadTokens)} | ${fmtNum(t.totalInputTokens)} | ${delta} | ${fmtOut(t.totalOutputTokens, t.thinkingTokens, t.replyTokens)} | ${fmtGap(t.gapFromPrevMs)} | ${escMd(t.modelLabel)}`;
    out.push(includeTools ? `${base} | ${escMd(formatToolsCell(t.precedingTools))} |` : `${base} |`);
  }
  return out;
}

/** Renders `00-overview.md` with family KPIs, subagent tree, hygiene matrix, aggregated mine, and file index. */
export function renderOverviewMarkdown(doc: BundleDocument, files?: readonly BundleFileEntry[]): string {
  const { meta, overview, mine } = doc;
  const k = overview.kpis;
  const climbNote = meta.climbedToParent
    ? `sim (solicitado: \`${meta.requestedSessionId.slice(0, 8)}\` → raiz: \`${meta.rootShortId}\`)`
    : `não (raiz: \`${meta.rootShortId}\`)`;
  const parStr = k.parallelismRatio !== null ? `${k.parallelismRatio.toFixed(2)}x` : "—";

  const lines: string[] = [
    `# Forensic Session Bundle — \`${meta.rootShortId}\``,
    "",
    "| Campo | Valor |",
    "| :--- | :--- |",
    `| Inspector Version | \`${meta.inspectorVersion}\` |`,
    `| Schema Version | \`${meta.schemaVersion}\` |`,
    `| Generated At | \`${meta.generatedAt}\` |`,
    `| Root Session ID | \`${meta.rootSessionId}\` |`,
    `| Requested Session ID | \`${meta.requestedSessionId}\` |`,
    `| Climbed to Parent | ${climbNote} |`,
    `| Mode | \`${meta.compact ? "compact" : "full"}\` |`,
    `| Family Size | Parent + ${fmtNum(k.subagentCount)} subagent(s) (${fmtNum(meta.totalSessions)} total${k.zeroTurnCount > 0 ? `, ${fmtNum(k.zeroTurnCount)} com 0 turnos` : ""}) |`,
    "",
    "## Family KPIs",
    "",
    "| Indicador | Valor |",
    "| :--- | ---: |",
    `| Turnos Combinados | ${fmtNum(k.totalTurns)} |`,
    `| Janela / Wall-Clock | ${fmtWindow(k.startedAtMs, k.endedAtMs, k.wallClockMs)} |`,
    `| Soma de Durações / Paralelismo | ${fmtDuration(k.sumDurationMs)} (${parStr}) |`,
    `| Pico Pai / Max Filho | ${fmtNum(k.parentPeakContextTokens)} / ${fmtNum(k.maxChildPeakContextTokens)} |`,
    `| Fresh Input Combinado | ${fmtNum(k.totalFreshInput)} |`,
    `| Cache Read Combinado | ${fmtNum(k.totalCacheRead)} |`,
    `| Cache Hit Ratio Ponderado | ${fmtPct(k.cacheHitRatio)} |`,
    `| Output Combinado (Thk / Rep) | ${fmtOut(k.totalOutput, k.totalThinking, k.totalReply)} |`,
    `| MCP / Writes / Shell / Errors | ${fmtNum(k.mcpCalls)} / ${fmtNum(k.writeCalls)} / ${fmtNum(k.shellCalls)} / ${fmtNum(k.errorCount)} |`,
    "",
    "## Subagent Tree",
    "",
    "| Role | ID | Label (`taskTitle [role]`) | Modelo | Turnos | T0 | Pico Ctx | Fresh In | Cache Read | Out (Thk/Rep) | MCP | Writes | Errors | Janela |",
    "| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  ];

  for (const n of overview.subagentTree.nodes) {
    lines.push(
      `| ${n.role} | \`${n.shortId}\` | ${escMd(n.title)} | ${escMd(formatModel(n.primaryModel, n.models, n.turns))} | ${fmtNum(n.turns)} | ${fmtNum(n.t0Fresh)} | ${fmtNum(n.peakContextTokens)} | ${fmtNum(n.totalFreshInput)} | ${fmtNum(n.totalCacheRead)} | ${fmtOut(n.totalOutput, n.totalThinking, n.totalReply)} | ${fmtNum(n.mcpCalls)} | ${fmtNum(n.writeCalls)} | ${fmtNum(n.errorCount)} | ${fmtWindow(n.startedAtMs, n.endedAtMs, n.durationMs)} |`,
    );
  }

  lines.push(
    "",
    "## Family Hygiene & Anomalies Matrix",
    "",
    "| Role | ID | Label | Modelo | Turnos | Pico Ctx | Step 0 | Inline % | Paginated | Duplicate | Busts (idle ≥5m) | Errors | Badges (`WARN`/`HIGH`) |",
    "| :--- | :--- | :--- | :--- | ---: | ---: | :--- | ---: | :--- | :--- | ---: | ---: | :--- |",
  );

  for (const row of overview.hygieneMatrix) {
    const step0 = [row.step0Subagent ? "subagent" : "", row.step0Probe ? "probe" : ""].filter(Boolean).join("+") || "—";
    const pag = `${fmtNum(row.paginatedReadsCount)} · ${fmtNum(row.paginatedReadsTokens)} (${fmtPct(row.paginatedShareOfContext)})`;
    const dup = `${fmtNum(row.duplicateReadsCount)} · ${fmtNum(row.duplicateReadsTokens)} (${row.duplicateSharePct.toFixed(1)}%)`;
    lines.push(`| ${row.role} | \`${row.shortId}\` | ${escMd(row.displayLabel)} | ${escMd(formatModel(row.primaryModel, row.models, row.turns))} | ${fmtNum(row.turns)} | ${fmtNum(row.peakContextTokens)} | ${step0} | ${row.inlineScriptPct.toFixed(1)}% | ${pag} | ${dup} | ${row.cacheBustCount} (${row.ttlCacheBustCount}) | ${fmtNum(row.errorCount)} | ${escMd(fmtBadges(row.badges))} |`);
  }

  lines.push(
    "",
    "## Family Mining (`mine --with-subagents --expand-inline-scripts --min-turns 1`)",
    "",
    `Sessões válidas: **${fmtNum(mine.header.validSessions)}** (${fmtNum(mine.header.validTurns)} turnos) | Baseline T0: **${fmtNum(mine.header.baselineT0)}** (\`${mine.header.baselineOrigin}\`)`,
    "",
    "### Top Commands (Pareto)", "",
    "| Comando Normalizado | Sessões | Chamadas | Erros | Δ Tokens | AUC Total |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  );
  if (mine.topCommands.length === 0) {
    lines.push("| *(nenhum comando registrado)* | 0 | 0 | 0 | 0 | 0 |");
  } else {
    for (const c of mine.topCommands) {
      lines.push(`| \`${escMd(c.command)}\` | ${fmtNum(c.sessions)} | ${fmtNum(c.calls)} | ${fmtNum(c.errors)} | ${fmtNum(c.deltaTokensTotal)} | ${fmtNum(c.aucTotal)} |`);
    }
  }

  lines.push("", "### Expanded Inline Scripts (`GROUP BY`)", "", "| Subcategoria | Bucket | Calls | % | Erros | Sessões | Amostra |", "| :--- | :--- | ---: | ---: | ---: | ---: | :--- |");
  const inline = mine.inlineScripts;
  if (!inline || inline.totalInlineCalls === 0) {
    lines.push("| *(nenhum script inline detectado)* | — | 0 | 0.0% | 0 | 0 | — |");
  } else {
    for (const g of inline.groups) {
      lines.push(`| \`${g.subcategory}\` | \`${escMd(g.primaryBucket)}\` | ${fmtNum(g.calls)} | ${g.sharePct.toFixed(1)}% | ${fmtNum(g.errors)} | ${fmtNum(g.sessionCount)} | \`${escMd(g.sample)}\` |`);
    }
  }

  if (mine.topCommandChains.length > 0) {
    lines.push("", "### Repetitive Command Chains", "", "| Cadeia | Tipo | Sessões | Ocorrências |", "| :--- | :--- | ---: | ---: |");
    for (const ch of mine.topCommandChains) lines.push(`| \`${escMd(ch.chain)}\` | ${ch.kind} | ${fmtNum(ch.sessions)} | ${fmtNum(ch.occurrences)} |`);
  }

  if (mine.earlyProbeByWorkspace.length > 0) {
    lines.push("", "### Prefix & Step 0", "", "| Workspace | Sessões | Com `invoke_subagent` | Sonda Implícita T1–T3 | Subagent Δ Méd. | Early Read AUC |", "| :--- | ---: | ---: | ---: | ---: | ---: |");
    for (const w of mine.earlyProbeByWorkspace) lines.push(`| ${escMd(w.workspaceLabel)} | ${fmtNum(w.sessions)} | ${fmtNum(w.withSubagentSessions)} | ${fmtNum(w.implicitProbeSessions)} | ${fmtNum(w.subagentAvgDelta)} | ${fmtNum(w.earlyReadAuc)} |`);
  }

  if (mine.coEditedPairs.length > 0) {
    lines.push("", "### Hot Co-Edits", "", "| Workspace | Par Co-Editado | Sessões | % Workspace | Calls | Turnos Méd. |", "| :--- | :--- | ---: | ---: | ---: | ---: |");
    for (const p of mine.coEditedPairs) lines.push(`| ${escMd(p.workspaceLabel)} | \`${escMd(p.fileA)}\` + \`${escMd(p.fileB)}\` | ${fmtNum(p.sessions)} | ${fmtPct(p.pctWorkspace)} | ${fmtNum(p.calls)} | ${p.avgTurns.toFixed(1)} |`);
  }

  if (mine.sessionScores.length > 0) {
    lines.push(
      "",
      "### Per-Session Score",
      "",
      "| ID | Role | Turnos | T0 Fresh | Ctx Atual | Reads Únicos | Reads Paginados | Reads Duplicados | Top Duplicado |",
      "| :--- | :--- | ---: | ---: | ---: | :--- | :--- | :--- | :--- |",
    );
    for (const s of mine.sessionScores) {
      const role = s.parentConversationId ? "subagent" : "parent";
      const topDup = s.topDuplicatePath
        ? `\`${escMd(s.topDuplicatePath)}\` (${s.topDuplicateReads}x · ${fmtNum(s.topDuplicateTokens)})`
        : "—";
      lines.push(
        `| \`${s.conversationId.slice(0, 8)}\` | ${role} | ${fmtNum(s.turns)} | ${fmtNum(s.t0Fresh)} | ${fmtNum(s.currentContextTokens)} | ${fmtNum(s.uniqueReadsCount)} · ${fmtNum(s.uniqueReadsTokens)} (${fmtPct(s.uniqueShareOfContext)}) | ${fmtNum(s.paginatedReadsCount)} · ${fmtNum(s.paginatedReadsTokens)} (${fmtPct(s.paginatedShareOfContext)}) | ${fmtNum(s.duplicateReadsCount)} · ${fmtNum(s.duplicateReadsTokens)} (${fmtPct(s.duplicateShareOfContext)}) | ${topDup} |`,
      );
    }
  }

  lines.push(
    "",
    "## Family Files Index",
    "",
    "| Arquivo | Sessão | Role | Turnos | Tamanho |",
    "| :--- | :--- | :--- | ---: | ---: |",
  );
  const sizeMap = new Map((files ?? meta.files).map((f) => [f.name, f.bytes]));
  const fmtSize = (name: string): string => {
    const b = sizeMap.get(name);
    return b !== undefined && b > 0 ? fmtKb(b) : "—";
  };
  lines.push(`| \`${OVERVIEW_FILE_NAME}\` | Family Overview | overview | ${fmtNum(k.totalTurns)} | ${fmtSize(OVERVIEW_FILE_NAME)} |`);
  for (const s of doc.sessions) {
    lines.push(
      `| \`${s.fileName}\` | \`${s.summary.conversationId.slice(0, 8)}\` — ${escMd(s.displayLabel)} | ${s.role} | ${fmtNum(s.analysis.turnCount)} | ${fmtSize(s.fileName)} |`,
    );
  }
  lines.push(`| \`${BUNDLE_JSON_FILE_NAME}\` | Self-contained JSON Document | data | ${fmtNum(k.totalTurns)} | ${fmtSize(BUNDLE_JSON_FILE_NAME)} |`);

  return lines.join("\n");
}

/** Renders a complete individual session dossier Markdown document. */
export function renderSessionMarkdown(
  session: BundleSessionEntry,
  options?: { compact?: boolean; headingLevel?: 1 | 2 },
): string {
  const compact = Boolean(options?.compact);
  const h1 = (options?.headingLevel ?? 1) === 1 ? "#" : "##";
  const h2 = (options?.headingLevel ?? 1) === 1 ? "##" : "###";
  const s = session.analysis;
  const b = session.contextBreakdown;
  const h = session.sessionHygiene;
  const aw = h.activeWindow;
  const shortId = session.summary.conversationId.slice(0, 8);
  const roleTag = session.role === "parent" ? "PARENT" : `SUBAGENT (depth ${session.depth})`;

  const lines: string[] = [
    `${h1} [${roleTag}] \`${shortId}\` — ${escMd(session.displayLabel)}`,
    "",
    "| Métrica | Valor |",
    "| :--- | :--- |",
    `| Conversation ID | \`${session.summary.conversationId}\` |`,
    `| Parent ID | ${session.parentId ? `\`${session.parentId}\`` : "—"} |`,
    `| Arquivo | \`${session.fileName}\` |`,
    `| Modelo | ${escMd(formatModel(s.primaryModel, s.models, s.turnCount))} |`,
    `| Janela | ${fmtWindow(session.startedAtMs, session.endedAtMs, session.durationMs)} |`,
    `| Turnos (\`gen_metadata\`) | ${fmtNum(s.turnCount)} |`,
    `| Turno 0 Fresh Input | ${fmtNum(s.turn0FreshInput)} (est. ${fmtNum(s.turn0EstimatedContext)}, gap ${fmtNum(s.turn0OverheadGap)}) |`,
    `| Pico de Contexto | ${fmtNum(s.peakInputTokens)} |`,
    `| Total Input (Fresh / Cache) | ${fmtNum(s.totalInput)} (${fmtNum(s.totalFreshInput)} / ${fmtNum(s.totalCacheRead)}) |`,
    `| Cache Hit Ratio | ${fmtPct(s.cacheHitRatio)} |`,
    `| Cache Busts (idle ≥ 5m) | ${s.cacheBustCount} (${s.ttlCacheBustCount}) |`,
    `| Compactações / Turnos >200k | ${s.compactionCount} / ${s.longContextTurns} |`,
    `| Output (Thinking / Reply) | ${fmtOut(s.totalOutput, s.totalThinking, s.totalReply)} |`,
    `| Errors | ${fmtNum(session.errorCount)} |`,
    "",
    `${h2} Context Breakdown (\`${b.source}\`)`,
    "",
    `Uso: **${fmtNum(b.currentContextTokens)} / ${fmtNum(b.headroom.contextLimit)}** | Unique: ${fmtNum(aw.uniqueReadsCount)} · ${fmtNum(aw.uniqueReadsTokens)} (${fmtPct(aw.uniqueShareOfContext)}) | Paginated: ${fmtNum(aw.paginatedReadsCount)} · ${fmtNum(aw.paginatedReadsTokens)} (${fmtPct(aw.paginatedShareOfContext)}) | Duplicate: ${fmtNum(aw.duplicateReadsCount)} · ${fmtNum(aw.duplicateReadsTokens)} (${aw.duplicateSharePct.toFixed(1)}%)`,
    "",
    "| Categoria Dinâmica | Blocos | Tokens | % Janela |",
    "| :--- | ---: | ---: | ---: |",
  ];

  for (const d of b.dynamicCategories) {
    lines.push(`| ${escMd(d.category)} | ${fmtNum(d.count)} | ${fmtNum(d.tokens)} | ${fmtPct(d.shareOfContext)} |`);
  }

  if (b.topDuplicateFiles.length > 0) {
    lines.push(
      "",
      "| Arquivo Duplicado | Leituras | Duplicadas | Tokens Duplicados |",
      "| :--- | ---: | ---: | ---: |",
    );
    for (const dup of b.topDuplicateFiles) {
      lines.push(`| \`${escMd(dup.path)}\` | ${dup.reads} | ${dup.duplicateReads} | ${fmtNum(dup.duplicateTokens)} |`);
    }
  }

  lines.push(
    "",
    `${h2} Session Hygiene`,
    "",
    "| Código | Severidade | Detalhe |",
    "| :--- | :---: | :--- |",
  );
  for (const a of h.alerts) {
    lines.push(`| \`${a.code}\` | **${a.severity}** | ${escMd(a.message)} |`);
  }

  lines.push(
    "",
    `${h2} Pareto por Ferramenta`,
    "",
    "| Ferramenta | Chamadas | Erros | Retorno | Δ Input Atribuído | AUC |",
    "| :--- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const p of s.toolPareto) {
    lines.push(
      `| \`${p.toolName}\` | ${p.calls} | ${p.errors} | ${fmtKb(p.totalResultBytes)} | ${fmtNum(p.attributedDeltaTokens)} | ${fmtNum(p.quadraticTokenCost)} |`,
    );
  }

  if (s.topInjections.length > 0) {
    lines.push(
      "",
      `${h2} Top Injeções (AUC)`,
      "",
      "| Turno | Ferramenta | Alvo | Retorno | Δ Tokens | Turnos Rest. | AUC |",
      "| ---: | :--- | :--- | ---: | ---: | ---: | ---: |",
    );
    for (const inj of s.topInjections.slice(0, 10)) {
      const spill = inj.spilledToDisk ? " [spill]" : "";
      lines.push(
        `| ${inj.genIdx} | \`${inj.toolName}\` | \`${escMd(inj.target)}\`${spill} | ${fmtKb(inj.resultBytes)} | +${fmtNum(inj.attributedDeltaTokens)} | ${inj.remainingTurns} | ${fmtNum(inj.quadraticTokenCost)} |`,
      );
    }
  }

  lines.push("", `${h2} Expanded Inline Scripts`, "");
  if (session.inlineScripts.totalInlineCalls === 0) {
    lines.push("*(nenhum script inline detectado nesta sessão)*");
  } else {
    lines.push(
      "| T# | Subcategoria | Bucket | Status | Comando |",
      "| ---: | :--- | :--- | :---: | :--- |",
    );
    for (const ev of session.inlineScripts.events) {
      lines.push(
        `| ${ev.turnIndex ?? "—"} | \`${ev.subcategory}\` | \`${escMd(ev.bucket)}\` | ${ev.isError ? "ERR" : "OK"} | \`${escMd(ev.compactCommand)}\` |`,
      );
    }
  }

  const notable = s.turns.filter((t) => t.event !== "NORMAL" || t.genIdx === 0);
  lines.push("", `${h2} Eventos Relevantes`, "", ...renderTurnRows(notable, false));
  if (notable.some((t) => t.event === "CACHE_BUST" || t.event === "CACHE_BUST_IDLE")) {
    lines.push(
      "",
      "> *Nota: O protocolo não informa a causa do cache miss (mutação de prefixo, eviction/réplica ou ociosidade); o corte de 5 min em `CACHE_BUST_IDLE` é apenas referência empírica.*",
    );
  }

  const displayedTurns = compact
    ? s.turns.filter((t) => t.genIdx === 0 || t.event !== "NORMAL" || hasAnyToolError(t.precedingTools))
    : s.turns;
  const omittedCount = s.turns.length - displayedTurns.length;
  const turnsHeader = compact
    ? `${h2} Turnos (Compact: ${fmtNum(displayedTurns.length)}/${fmtNum(s.turns.length)}, ${fmtNum(omittedCount)} NORMAL omitidos)`
    : `${h2} Turnos (${fmtNum(s.turns.length)})`;

  lines.push("", turnsHeader, "", ...renderTurnRows(displayedTurns, true));
  return lines.join("\n");
}

/** Renders a single consolidated Markdown document with navigation TOC and all family sections. */
export function renderSingleFileMarkdown(doc: BundleDocument): string {
  const tocLines: string[] = [
    `# Forensic Session Bundle (Single File) — \`${doc.meta.rootShortId}\``,
    "",
    "## Navigation",
    "",
    `- [00 — Overview & Family Hygiene](#00-overview)`,
  ];
  for (const s of doc.sessions) {
    const anchor = s.fileName.replace(/\.md$/, "").replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    tocLines.push(`- [${s.fileName} — ${escMd(s.displayLabel)}](#${anchor})`);
  }

  const sections: string[] = [
    tocLines.join("\n"),
    `---\n\n<a id="00-overview"></a>\n\n${renderOverviewMarkdown(doc)}`,
  ];

  for (const s of doc.sessions) {
    const anchor = s.fileName.replace(/\.md$/, "").replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    sections.push(
      `---\n\n<a id="${anchor}"></a>\n\n${renderSessionMarkdown(s, { compact: doc.meta.compact, headingLevel: 2 })}`,
    );
  }

  return sections.join("\n\n");
}

/** Serializes `BundleDocument` as formatted or minified JSON according to `doc.meta.compact`. */
export function stringifyBundleDocument(doc: BundleDocument): string {
  return doc.meta.compact ? JSON.stringify(doc) : JSON.stringify(doc, null, 2);
}

/**
 * Renders all package files (`00-overview.md`, `01-parent-*.md`, `02-sub-*.md`, `bundle.json`)
 * and stabilizes exact UTF-8 byte sizes in `doc.meta.files`.
 */
export function buildBundleFiles(doc: BundleDocument): RenderedBundleFile[] {
  const sessionFiles: RenderedBundleFile[] = doc.sessions.map((s) => {
    const content = renderSessionMarkdown(s, { compact: doc.meta.compact, headingLevel: 1 });
    return { name: s.fileName, content, bytes: encoder.encode(content).byteLength };
  });

  // First pass to compute overview bytes with placeholder size entries
  const placeholderFiles: BundleFileEntry[] = [
    { name: OVERVIEW_FILE_NAME, bytes: 0 },
    ...sessionFiles.map((f) => ({ name: f.name, bytes: f.bytes })),
    { name: BUNDLE_JSON_FILE_NAME, bytes: 0 },
  ];

  let overviewContent = renderOverviewMarkdown(doc, placeholderFiles);
  let overviewBytes = encoder.encode(overviewContent).byteLength;

  // Stabilize overview + bundle.json byte sizes in at most 4 iterations
  let jsonBytesEst = 0;
  let jsonContent = "";
  for (let i = 0; i < 4; i++) {
    const currentFiles: BundleFileEntry[] = [
      { name: OVERVIEW_FILE_NAME, bytes: overviewBytes },
      ...sessionFiles.map((f) => ({ name: f.name, bytes: f.bytes })),
      { name: BUNDLE_JSON_FILE_NAME, bytes: jsonBytesEst },
    ];
    overviewContent = renderOverviewMarkdown(doc, currentFiles);
    const nextOverviewBytes = encoder.encode(overviewContent).byteLength;
    doc.meta.files = [
      { name: OVERVIEW_FILE_NAME, bytes: nextOverviewBytes },
      ...sessionFiles.map((f) => ({ name: f.name, bytes: f.bytes })),
      { name: BUNDLE_JSON_FILE_NAME, bytes: jsonBytesEst },
    ];
    jsonContent = stringifyBundleDocument(doc);
    const nextJsonBytes = encoder.encode(jsonContent).byteLength;
    const converged = nextOverviewBytes === overviewBytes && nextJsonBytes === jsonBytesEst;
    overviewBytes = nextOverviewBytes;
    jsonBytesEst = nextJsonBytes;
    if (converged) break;
  }

  return [
    { name: OVERVIEW_FILE_NAME, content: overviewContent, bytes: overviewBytes },
    ...sessionFiles,
    { name: BUNDLE_JSON_FILE_NAME, content: jsonContent, bytes: jsonBytesEst },
  ];
}
