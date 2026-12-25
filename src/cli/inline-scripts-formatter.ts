import type { InlineScriptEvent, InlineScriptGroup, InlineScriptsReport } from "../core/inline-scripts.ts";

const fmtNum = (n: number): string => n.toLocaleString("en-US");
const fmtPct = (pct: number): string => `${pct.toFixed(1)}%`;
const escMd = (s: string): string => s.replace(/\|/g, "\\|").replace(/`/g, "\\`").replace(/\r?\n/g, " ");

const DEFAULT_MAX_DETAIL_ROWS = 30;
const MAX_SHOWN_TURN_REFS = 8;

function formatTurnRefs(turnRefs: readonly number[]): string {
  if (turnRefs.length === 0) return "—";
  if (turnRefs.length <= MAX_SHOWN_TURN_REFS) {
    return turnRefs.map((t) => `T${t}`).join(", ");
  }
  const head = turnRefs.slice(0, 6).map((t) => `T${t}`).join(", ");
  return `${head} … (+${turnRefs.length - 6})`;
}

function formatGroupSubcategory(g: InlineScriptGroup): string {
  if (g.subcategory === "ps:git_chained" && g.gitCommitCalls > 0) {
    return `\`${g.subcategory}\` *(commit: ${fmtNum(g.gitCommitCalls)})*`;
  }
  return `\`${g.subcategory}\``;
}

function formatEventSubcategory(ev: InlineScriptEvent): string {
  if (ev.subcategory === "ps:git_chained" && ev.hasGitCommit) {
    return `\`${ev.subcategory}\` *(git commit)*`;
  }
  return `\`${ev.subcategory}\``;
}

/** Formats the inline-scripts drilldown section for `inspect <id> --expand-inline-scripts`. */
export function formatInspectInlineScriptsMd(
  report: InlineScriptsReport,
  options?: { maxDetailRows?: number },
): string {
  const maxDetailRows = Math.max(1, options?.maxDetailRows ?? DEFAULT_MAX_DETAIL_ROWS);
  const lines: string[] = ["## Drilldown de Scripts Inline", ""];

  if (report.totalInlineCalls === 0) {
    lines.push("*(nenhum script inline detectado nesta sessão)*");
    return lines.join("\n");
  }

  lines.push(
    `Total inline: **${fmtNum(report.totalInlineCalls)}** chamada(s) | Erros: **${fmtNum(report.totalInlineErrors)}** | Subcategorias: **${fmtNum(report.groups.length)}**`,
    "",
    "### Resumo (`GROUP BY`)",
    "",
    "| Subcategoria | Bucket | Calls | % | Erros | Turnos | Amostra Compactada |",
    "| :--- | :--- | ---: | ---: | ---: | :--- | :--- |",
  );

  for (const g of report.groups) {
    lines.push(
      `| ${formatGroupSubcategory(g)} | \`${escMd(g.primaryBucket)}\` | ${fmtNum(g.calls)} | ${fmtPct(g.sharePct)} | ${fmtNum(g.errors)} | ${formatTurnRefs(g.turnRefs)} | \`${escMd(g.sample)}\` |`,
    );
  }

  lines.push(
    "",
    "### Detalhe por Turno",
    "",
    "| T# | Subcategoria | Status | Comando Compactado |",
    "| ---: | :--- | :---: | :--- |",
  );

  const visibleEvents = report.events.slice(0, maxDetailRows);
  for (const ev of visibleEvents) {
    const turnCell = ev.turnIndex !== null ? String(ev.turnIndex) : "—";
    const statusCell = ev.isError ? "ERR" : "OK";
    lines.push(
      `| ${turnCell} | ${formatEventSubcategory(ev)} | ${statusCell} | \`${escMd(ev.compactCommand)}\` |`,
    );
  }

  const remaining = report.events.length - visibleEvents.length;
  if (remaining > 0) {
    lines.push(
      "",
      `> *Exibindo ${fmtNum(visibleEvents.length)} de ${fmtNum(report.events.length)} execuções inline (+${fmtNum(remaining)} restantes).*`,
    );
  }

  return lines.join("\n");
}

/** Formats the multi-session inline-scripts drilldown section for `mine ... --expand-inline-scripts`. */
export function formatMineInlineScriptsMd(report: InlineScriptsReport): string {
  const lines: string[] = [
    "## Drilldown de Scripts Inline (GROUP BY)",
    "",
    "| Subcategoria | Bucket | Calls | % | Erros | Sessões | Amostra Compactada |",
    "| :--- | :--- | ---: | ---: | ---: | ---: | :--- |",
  ];

  if (report.totalInlineCalls === 0) {
    lines.push("| *(nenhum script inline detectado)* | — | 0 | 0.0% | 0 | 0 | — |");
    return lines.join("\n");
  }

  for (const g of report.groups) {
    lines.push(
      `| ${formatGroupSubcategory(g)} | \`${escMd(g.primaryBucket)}\` | ${fmtNum(g.calls)} | ${fmtPct(g.sharePct)} | ${fmtNum(g.errors)} | ${fmtNum(g.sessionCount)} | \`${escMd(g.sample)}\` |`,
    );
  }

  lines.push(
    `| **Total** | — | **${fmtNum(report.totalInlineCalls)}** | **100.0%** | **${fmtNum(report.totalInlineErrors)}** | **${fmtNum(report.sessionCount)}** | — |`,
  );

  return lines.join("\n");
}
