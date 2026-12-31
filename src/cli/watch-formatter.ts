import type { WatchOptions, WatchRow } from "./watch.ts";

export function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/[\r\n\t]+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 3))}...`;
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`;
  return String(tokens);
}

export function formatTtlCountdown(ttlRemainingMs: number): string {
  if (ttlRemainingMs <= 0) return "EXPIRED";
  const totalSec = Math.ceil(ttlRemainingMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatIdleDuration(idleMs: number, lastActivityMs: number): string {
  if (lastActivityMs <= 0) return "-";
  const totalSec = Math.floor(Math.max(0, idleMs) / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (totalMin < 60) return `${totalMin}m${String(secs).padStart(2, "0")}s`;
  const totalHours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (totalHours < 24) return `${totalHours}h${String(mins).padStart(2, "0")}m`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return `${days}d${String(hours).padStart(2, "0")}h`;
}

export function formatClockTime(nowMs: number): string {
  const d = new Date(nowMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function formatWatchRowCells(
  row: WatchRow,
): [string, string, string, string, string, string, string, string] {
  const m = row.metrics;
  const pct = (m.contextRatio * 100).toFixed(1);
  const ctxCell = `${pct}% (${formatCompactTokens(m.currentContextTokens)}) ${m.zoneLabel}`;
  const ttlCell = formatTtlCountdown(m.ttlRemainingMs);
  const cacheCell =
    m.turnCount > 0
      ? `${(m.globalCacheHitRatio * 100).toFixed(1)}% / ${(m.lastTurnCacheHitRatio * 100).toFixed(1)}%`
      : "- / -";
  const idleCell = formatIdleDuration(m.idleMs, m.lastActivityMs);

  return [
    row.conversationId.slice(0, 8),
    truncateText(row.title || "(untitled)", 26),
    truncateText(m.activeModel, 26),
    ctxCell,
    ttlCell,
    cacheCell,
    String(m.turnCount),
    idleCell,
  ];
}

export function formatWatchFrame(
  rows: WatchRow[],
  options: WatchOptions,
  nowMs = Date.now(),
): string {
  const filters: string[] = [];
  if (options.sessions.length > 0) {
    filters.push(`sessions: ${options.sessions.join(",")}`);
    if (options.hasExplicitLimit) filters.push(`limit: ${options.limit}`);
  } else {
    filters.push(`limit: ${options.limit}`);
  }
  filters.push(`max-idle: ${options.maxIdleMin > 0 ? `${options.maxIdleMin}m` : "off"}`);
  filters.push(`ws: ${options.workspace.trim() || "ALL"}`);

  const headerLine = `Antigravity Watch | ${formatClockTime(nowMs)} | interval: ${options.intervalSec}s | ${filters.join(" | ")} | Ctrl+C to exit`;
  const headers = [
    "ID",
    "Title",
    "Model",
    "Context (% + Zone)",
    "TTL",
    "Cache (Global/Last)",
    "Turns",
    "Idle",
  ] as const;
  const cellRows = rows.map(formatWatchRowCells);
  const widths = headers.map((h, idx) =>
    Math.max(h.length, ...cellRows.map((r) => (r[idx] ?? "").length)),
  );
  const formatRow = (cells: ReadonlyArray<string>, rightAlign = false): string =>
    cells
      .map((cell, i) =>
        rightAlign && i === 6
          ? cell.padStart(widths[i] ?? cell.length)
          : cell.padEnd(widths[i] ?? cell.length),
      )
      .join(" | ");

  const lines = [
    headerLine,
    "",
    formatRow(headers),
    widths.map((w) => "-".repeat(w)).join("-|-"),
  ];
  if (cellRows.length === 0) {
    lines.push(
      options.maxIdleMin > 0 && options.sessions.length === 0
        ? `(no sessions within max-idle ${options.maxIdleMin}m — use --max-idle 0 to show all)`
        : "(no matching sessions found)",
    );
  } else {
    for (const cells of cellRows) lines.push(formatRow(cells, true));
  }
  return lines.join("\n");
}
