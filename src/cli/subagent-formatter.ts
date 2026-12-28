import { truncatePreservingSuffix, truncateSubagentLabel } from "../core/subagent-labels.ts";
import type { SubagentTreeNode, SubagentTreeReport } from "../core/subagent-tree.ts";

const fmtNum = (n: number): string => n.toLocaleString("en-US");
const fmtCompact = (n: number): string => {
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
};
const escMd = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const pad2 = (n: number): string => String(n).padStart(2, "0");

function formatOutCell(total: number, thinking: number, reply: number): string {
  if (total <= 0) return "—";
  return `${fmtCompact(total)} (${fmtCompact(thinking)}/${fmtCompact(reply)})`;
}

function formatOutRollupText(total: number, thinking: number, reply: number): string {
  if (total <= 0) return "**0** Out (0/0)";
  const thinkPct = ((thinking / total) * 100).toFixed(1);
  return `**${fmtNum(total)}** Out (${fmtNum(thinking)}/${fmtNum(reply)} · ${thinkPct}% think)`;
}

function fmtTimeHms(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatDurationCompact(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  return secs < 60 ? `${secs.toFixed(1)}s` : `${Math.floor(secs / 60)}m${Math.round(secs % 60)}s`;
}

function formatWindowCell(startedAtMs: number | null, endedAtMs: number | null, durationMs: number | null): string {
  if (startedAtMs === null && endedAtMs === null) return "—";
  const startStr = startedAtMs !== null ? fmtTimeHms(startedAtMs) : "?";
  const endStr = endedAtMs !== null ? fmtTimeHms(endedAtMs) : "?";
  const durStr = durationMs !== null ? ` (${formatDurationCompact(durationMs)})` : "";
  return `${startStr}–${endStr}${durStr}`;
}

function formatNodeModelCell(n: SubagentTreeNode): string {
  if (n.turns === 0 || !n.primaryModel) return "— (0 turns)";
  if (n.models.length > 1) return `${escMd(n.primaryModel)} (+${n.models.length - 1})`;
  return escMd(n.primaryModel);
}

const MAX_TREE_TITLE_LEN = 72;

function formatNodeTitleCell(n: SubagentTreeNode): string {
  const formatted =
    n.role === "subagent" && (n.taskTitle || n.agentName)
      ? truncateSubagentLabel(n.taskTitle ?? n.title, n.agentName, MAX_TREE_TITLE_LEN, n.id)
      : truncatePreservingSuffix(n.title, MAX_TREE_TITLE_LEN);
  const base = escMd(formatted);
  return n.statusNote && n.turns === 0 ? `${base} *(${n.statusNote})*` : base;
}

export function formatSubagentTreeMd(
  report: SubagentTreeReport,
  options?: { headingLevel?: 2 | 3 },
): string {
  const heading = (options?.headingLevel ?? 2) === 2 ? "##" : "###";
  const r = report.rollup;
  const zeroSummary =
    r.zeroTurnCount > 0 ? `${fmtNum(r.zeroTurnCount)} com 0 turnos` : "todos com turnos";

  const lines: string[] = [
    `${heading} Árvore de Subagentes & Rollup`,
    "",
    "| Role | ID | Título | Modelo | Turnos | T0 | Pico Ctx | Fresh In | Cache | Out (Thk/Rep) | MCP | Writes | Erros | Janela (HH:MM:SS) |",
    "| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |",
  ];

  for (const n of report.nodes) {
    lines.push(
      `| ${n.role} | \`${n.shortId}\` | ${formatNodeTitleCell(n)} | ${formatNodeModelCell(n)} | ${fmtNum(n.turns)} | ${fmtNum(n.t0Fresh)} | ${fmtNum(n.peakContextTokens)} | ${fmtNum(n.totalFreshInput)} | ${fmtNum(n.totalCacheRead)} | ${formatOutCell(n.totalOutput, n.totalThinking, n.totalReply)} | ${fmtNum(n.mcpCalls)} | ${fmtNum(n.writeCalls)} | ${fmtNum(n.errorCount)} | ${formatWindowCell(n.startedAtMs, n.endedAtMs, n.durationMs)} |`,
    );
  }

  const rollupOutCell = formatOutCell(r.combinedOutput, r.combinedThinking, r.combinedReply);
  const childrenOutText = formatOutRollupText(r.childrenOutput, r.childrenThinking, r.childrenReply);
  const combinedOutText = formatOutRollupText(r.combinedOutput, r.combinedThinking, r.combinedReply);

  lines.push(
    `| **Rollup (Pai + ${fmtNum(r.subagentCount)} Filhos)** | — | ${zeroSummary} | — | **${fmtNum(r.combinedTurns)}** | — | **Pai ${fmtNum(r.parentPeakContextTokens)}** (Max Filho ${fmtNum(r.maxChildPeakContextTokens)}) | **${fmtNum(r.combinedFreshInput)}** | **${fmtNum(r.combinedCacheRead)}** | **${rollupOutCell}** | **${fmtNum(r.combinedMcpCalls)}** | **${fmtNum(r.combinedWriteCalls)}** | **${fmtNum(r.combinedErrors)}** | Shell: ${fmtNum(r.combinedShellCalls)} |`,
    "",
    `> **Isolamento de Pico:** Pico Pai = **${fmtNum(r.parentPeakContextTokens)}** tokens vs. Max Filho = **${fmtNum(r.maxChildPeakContextTokens)}** tokens | **Somente Filhos:** **${fmtNum(r.childrenFreshInput)}** Fresh In, **${fmtNum(r.childrenCacheRead)}** Cache Read, ${childrenOutText} | **Total Combinado:** **${fmtNum(r.combinedTurns)}** turnos, **${fmtNum(r.combinedFreshInput)}** Fresh In, **${fmtNum(r.combinedCacheRead)}** Cache Read, ${combinedOutText}, **${fmtNum(r.combinedMcpCalls)}** MCP, **${fmtNum(r.combinedWriteCalls)}** Writes, **${fmtNum(r.combinedShellCalls)}** Shell, **${fmtNum(r.combinedErrors)}** Erros.`,
  );

  return lines.join("\n");
}

export function formatSubagentTreesMd(reports: readonly SubagentTreeReport[]): string {
  if (reports.length === 0) return "";
  if (reports.length === 1) return formatSubagentTreeMd(reports[0]!, { headingLevel: 2 });

  const sections: string[] = ["## Árvore de Subagentes & Rollup"];
  for (const r of reports) {
    const parent = r.nodes[0];
    const label = parent ? `\`${parent.shortId}\` ${escMd(parent.title)}` : `\`${r.parentId.slice(0, 8)}\``;
    sections.push("", `### Raiz ${label}`, "", formatSubagentTreeMd(r, { headingLevel: 3 }).replace(/^### Árvore de Subagentes & Rollup\n\n/, ""));
  }
  return sections.join("\n");
}
