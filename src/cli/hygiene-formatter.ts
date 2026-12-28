import type { SessionHygieneReport } from "../core/session-hygiene.ts";

const fmtNum = (n: number): string => n.toLocaleString("en-US");
const fmtPct = (r: number): string => `${(r * 100).toFixed(1)}%`;
const escMd = (s: string): string => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

export function formatSessionHygieneMd(h: SessionHygieneReport): string {
  const id = h.identity;
  const s0 = h.step0;
  const aw = h.activeWindow;

  const lines: string[] = [
    "## Higiene & Mineração da Sessão",
    "",
    "### Badges de Higiene",
    "",
    "| Código | Severidade | Detalhe |",
    "| :--- | :---: | :--- |",
  ];

  for (const a of h.alerts) {
    lines.push(`| \`${a.code}\` | **${a.severity}** | ${escMd(a.message)} |`);
  }

  const pagPart =
    aw.paginatedReadsCount > 0 || aw.paginatedReadsTokens > 0
      ? ` \\| Paginados: ${fmtNum(aw.paginatedReadsCount)} · ${fmtNum(aw.paginatedReadsTokens)} (${fmtPct(aw.paginatedShareOfContext)})`
      : "";

  lines.push(
    "",
    "### Identidade, Prefixo & Passo 0",
    "",
    "| Métrica | Valor |",
    "| :--- | :--- |",
    `| Perfil / Bitmask | \`${id.profile}\` (\`0x${id.bitmask.toString(16)}\`) |`,
    `| T0 Fresh / Baseline | ${fmtNum(id.t0Fresh)} / ${fmtNum(id.baselineT0)} (\`${escMd(id.baselineSource)}\`) |`,
    `| Δ T0 Ocioso (Fresh / Cache Est.) | ${fmtNum(id.idleT0FreshEst)} / ${fmtNum(id.idleT0CacheEst)} (MCP calls: ${fmtNum(id.mcpCalls)}) |`,
    `| Passo 0 — Subagentes | ${s0.usedSubagent ? `sim (${fmtNum(s0.subagentCount)}, Δ ${fmtNum(s0.subagentDelta)})` : "não"} |`,
    `| Passo 0 — Sonda Implícita T1–T3 | ${s0.implicitProbeT1T3 ? "sim" : "não"} (Early Read AUC: ${fmtNum(s0.earlyReadAuc)}) |`,
    `| Janela Ativa — File Reads (\`${aw.mode}\`) | Únicos: ${fmtNum(aw.uniqueReadsCount)} · ${fmtNum(aw.uniqueReadsTokens)} (${fmtPct(aw.uniqueShareOfContext)})${pagPart} \\| Duplicados: ${fmtNum(aw.duplicateReadsCount)} · ${fmtNum(aw.duplicateReadsTokens)} (${aw.duplicateSharePct.toFixed(1)}%) |`,
  );

  if (s0.topEarlyReads.length > 0) {
    lines.push(
      "",
      "### Top Leituras no Passo 0 (`T1–T3`)",
      "",
      "| Arquivo | Leituras | Δ Tokens | AUC (T1–T3) |",
      "| :--- | ---: | ---: | ---: |",
    );
    for (const r of s0.topEarlyReads) {
      lines.push(`| \`${escMd(r.path)}\` | ${fmtNum(r.reads)} | ${fmtNum(r.deltaTokens)} | ${fmtNum(r.auc)} |`);
    }
  }

  if (h.commands.topCommands.length > 0) {
    lines.push(
      "",
      `### Comandos Normalizados (Inline Script Share: ${h.commands.inlineScriptSharePct.toFixed(1)}% — ${fmtNum(h.commands.inlineScriptCalls)}/${fmtNum(h.commands.totalCommandCalls)})`,
      "",
      "| Bucket | Chamadas | Erros | Taxa Erro | Δ Tokens | AUC |",
      "| :--- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const c of h.commands.topCommands) {
      lines.push(
        `| \`${escMd(c.bucket)}\` | ${fmtNum(c.calls)} | ${fmtNum(c.errors)} | ${fmtPct(c.errorRate)} | ${fmtNum(c.deltaTokens)} | ${fmtNum(c.auc)} |`,
      );
    }
  }

  if (h.commands.topChains.length > 0) {
    lines.push(
      "",
      "### Cadeias Repetitivas de Comandos (≥ 2 ocorrências)",
      "",
      "| Cadeia | Tipo | Ocorrências |",
      "| :--- | :--- | ---: |",
    );
    for (const ch of h.commands.topChains) {
      lines.push(`| \`${escMd(ch.chain)}\` | ${ch.kind} | ${fmtNum(ch.occurrences)} |`);
    }
  }

  if (h.writeChurn.topEditedFiles.length > 0) {
    lines.push(
      "",
      `### Churn de Escrita (Erros \`write_file\`: ${fmtNum(h.writeChurn.writeFileErrors)})`,
      "",
      "| Arquivo | Edits | Writes | Erros | Δ Tokens | AUC |",
      "| :--- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const f of h.writeChurn.topEditedFiles) {
      lines.push(
        `| \`${escMd(f.path)}\` | ${fmtNum(f.editCalls)} | ${fmtNum(f.writeCalls)} | ${fmtNum(f.errors)} | ${fmtNum(f.deltaTokens)} | ${fmtNum(f.auc)} |`,
      );
    }
  }

  return lines.join("\n");
}
