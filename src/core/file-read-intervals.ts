export interface LineInterval {
  start: number;
  end: number;
}

export type ResolvedReadInterval =
  | { kind: "range"; start: number; end: number; totalLines: number }
  | { kind: "full" };

export interface ReadArgsMeta {
  path: string;
  startLine: number | null;
  endLine: number | null;
}

export interface ReadResultMeta {
  headerStart: number | null;
  headerEnd: number | null;
  returnedLineCount: number | null;
  isTruncated: boolean;
}

export interface ReadRangeMeta {
  startLine: number | null;
  endLine: number | null;
  headerStart: number | null;
  headerEnd: number | null;
  returnedLineCount: number | null;
  isTruncated: boolean;
}

export type ReadClassificationKind = "unique" | "paginated" | "partial" | "duplicate";

export interface ReadClassification {
  normalizedPath: string;
  kind: ReadClassificationKind;
  overlapLines: number;
  totalLines: number | null;
  /** True only when the read contributed tokens to File Reads (Duplicate). */
  hasDuplicate: boolean;
  interval: ResolvedReadInterval;
}

export interface ReadTokenPartition {
  uniqueTokens: number;
  paginatedTokens: number;
  duplicateTokens: number;
}

interface TrackedPathState {
  hasFullRead: boolean;
  intervals: LineInterval[];
}

const PATH_KEYS = ["Path", "path", "AbsolutePath", "TargetFile"] as const;
const PARTIAL_HEADER_RE = /^Partial read \(lines (\d+)-(\d+) of \d+\)/i;
const SHOWING_HEADER_RE = /^Showing lines (\d+)-(\d+) of \d+/i;

export function normalizeReadPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^file:\/\/\//i, "").replace(/\\/g, "/");
  const collapsed = trimmed.replace(/\/{2,}/g, "/");
  if (/^[a-zA-Z]:\//.test(collapsed)) {
    return collapsed[0]!.toLowerCase() + collapsed.slice(1);
  }
  return collapsed;
}

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const intVal = Math.floor(value);
  return intVal >= 1 ? intVal : null;
}

export function extractReadArgsMeta(argsJson: string): ReadArgsMeta {
  if (!argsJson) return { path: "", startLine: null, endLine: null };
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown>;
    let path = "";
    for (const key of PATH_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim().length > 0) {
        path = val.trim();
        break;
      }
    }
    return {
      path,
      startLine: parsePositiveInt(parsed.StartLine),
      endLine: parsePositiveInt(parsed.EndLine),
    };
  } catch {
    return { path: "", startLine: null, endLine: null };
  }
}

function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  const trimmed = text.endsWith("\r\n")
    ? text.slice(0, -2)
    : text.endsWith("\n")
      ? text.slice(0, -1)
      : text;
  if (trimmed.length === 0) return 0;
  return trimmed.split("\n").length;
}

export function parseReadResultMeta(resultText: string): ReadResultMeta {
  if (!resultText) {
    return { headerStart: null, headerEnd: null, returnedLineCount: null, isTruncated: false };
  }

  const nlIdx = resultText.indexOf("\n");
  const firstLine = (nlIdx >= 0 ? resultText.slice(0, nlIdx) : resultText).replace(/\r$/, "");
  const body = nlIdx >= 0 ? resultText.slice(nlIdx + 1) : "";

  const partialMatch = PARTIAL_HEADER_RE.exec(firstLine);
  if (partialMatch) {
    const headerStart = parsePositiveInt(Number(partialMatch[1]));
    const headerEnd = parsePositiveInt(Number(partialMatch[2]));
    return {
      headerStart,
      headerEnd,
      returnedLineCount: body.length > 0 ? countTextLines(body) : null,
      isTruncated: true,
    };
  }

  const showingMatch = SHOWING_HEADER_RE.exec(firstLine);
  if (showingMatch) {
    const headerStart = parsePositiveInt(Number(showingMatch[1]));
    const headerEnd = parsePositiveInt(Number(showingMatch[2]));
    return {
      headerStart,
      headerEnd,
      returnedLineCount: body.length > 0 ? countTextLines(body) : null,
      isTruncated: false,
    };
  }

  return {
    headerStart: null,
    headerEnd: null,
    returnedLineCount: countTextLines(resultText),
    isTruncated: false,
  };
}

export function mergeReadRangeMeta(
  args: Pick<ReadArgsMeta, "startLine" | "endLine">,
  result?: ReadResultMeta | null,
): ReadRangeMeta {
  return {
    startLine: args.startLine,
    endLine: args.endLine,
    headerStart: result?.headerStart ?? null,
    headerEnd: result?.headerEnd ?? null,
    returnedLineCount: result?.returnedLineCount ?? null,
    isTruncated: result?.isTruncated ?? false,
  };
}

/**
 * Resolves a finite closed line interval [start, end] without ever producing Infinity or NaN.
 */
export function resolveEffectiveReadInterval(meta?: Partial<ReadRangeMeta> | null): ResolvedReadInterval {
  if (!meta) return { kind: "full" };

  const start = meta.startLine ?? meta.headerStart ?? null;
  const requestedEnd = meta.endLine ?? meta.headerEnd ?? null;
  const returnedLines =
    typeof meta.returnedLineCount === "number" &&
    Number.isFinite(meta.returnedLineCount) &&
    meta.returnedLineCount > 0
      ? Math.floor(meta.returnedLineCount)
      : null;
  const isTruncated = Boolean(meta.isTruncated);
  const hasExplicitHeader = meta.headerStart !== null && meta.headerStart !== undefined;

  if (start !== null && requestedEnd !== null && requestedEnd >= start) {
    const requestedSpan = requestedEnd - start + 1;
    let effectiveEnd = requestedEnd;

    if (isTruncated && returnedLines !== null) {
      effectiveEnd = Math.min(requestedEnd, start + returnedLines - 1);
    } else if (!hasExplicitHeader && returnedLines !== null && returnedLines < requestedSpan) {
      effectiveEnd = start + returnedLines - 1;
    }

    const totalLines = effectiveEnd - start + 1;
    return { kind: "range", start, end: effectiveEnd, totalLines };
  }

  if (returnedLines !== null) {
    const effectiveStart = start ?? 1;
    const effectiveEnd = effectiveStart + returnedLines - 1;
    return { kind: "range", start: effectiveStart, end: effectiveEnd, totalLines: returnedLines };
  }

  return { kind: "full" };
}

function mergeIntervals(intervals: readonly LineInterval[]): LineInterval[] {
  if (intervals.length <= 1) return intervals.map((it) => ({ ...it }));
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineInterval[] = [{ start: sorted[0]!.start, end: sorted[0]!.end }];

  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    if (curr.start <= prev.end + 1) {
      if (curr.end > prev.end) prev.end = curr.end;
    } else {
      merged.push({ start: curr.start, end: curr.end });
    }
  }
  return merged;
}

function computeOverlapLines(intervals: readonly LineInterval[], target: LineInterval): number {
  let overlap = 0;
  for (const it of intervals) {
    if (it.end < target.start) continue;
    if (it.start > target.end) break;
    const lo = Math.max(it.start, target.start);
    const hi = Math.min(it.end, target.end);
    if (lo <= hi) overlap += hi - lo + 1;
  }
  return overlap;
}

/**
 * Exact conservative token partition preserving:
 * uniqueTokens + paginatedTokens + duplicateTokens === tokens.
 */
export function partitionReadTokens(
  tokens: number,
  classification: ReadClassification,
): ReadTokenPartition {
  const safeTokens = Math.max(0, Math.round(tokens));
  if (safeTokens === 0) {
    return { uniqueTokens: 0, paginatedTokens: 0, duplicateTokens: 0 };
  }

  if (classification.kind === "unique") {
    return { uniqueTokens: safeTokens, paginatedTokens: 0, duplicateTokens: 0 };
  }
  if (classification.kind === "paginated") {
    return { uniqueTokens: 0, paginatedTokens: safeTokens, duplicateTokens: 0 };
  }
  if (classification.kind === "duplicate") {
    return { uniqueTokens: 0, paginatedTokens: 0, duplicateTokens: safeTokens };
  }

  const total = classification.totalLines;
  if (total === null || total <= 0) {
    return { uniqueTokens: 0, paginatedTokens: 0, duplicateTokens: safeTokens };
  }

  const clampedOverlap = Math.min(total, Math.max(0, classification.overlapLines));
  const duplicateTokens = Math.round(safeTokens * (clampedOverlap / total));
  return {
    uniqueTokens: 0,
    paginatedTokens: safeTokens - duplicateTokens,
    duplicateTokens,
  };
}

/**
 * Stateful, deterministic tracker of covered line intervals per normalized file path.
 */
export class FileReadIntervalTracker {
  private readonly state = new Map<string, TrackedPathState>();

  invalidate(rawPath: string): void {
    const normalized = rawPath ? normalizeReadPath(rawPath) : "";
    if (!normalized) return;
    this.state.delete(normalized);
  }

  reset(): void {
    this.state.clear();
  }

  recordRead(rawPath: string, rangeMeta?: Partial<ReadRangeMeta> | null): ReadClassification {
    const normalizedPath = rawPath ? normalizeReadPath(rawPath) : "";
    const interval = resolveEffectiveReadInterval(rangeMeta);

    if (!normalizedPath) {
      return {
        normalizedPath: "",
        kind: "unique",
        overlapLines: 0,
        totalLines: interval.kind === "range" ? interval.totalLines : null,
        hasDuplicate: false,
        interval,
      };
    }

    const existing = this.state.get(normalizedPath);
    if (!existing) {
      this.state.set(normalizedPath, {
        hasFullRead: interval.kind === "full",
        intervals: interval.kind === "range" ? [{ start: interval.start, end: interval.end }] : [],
      });
      return {
        normalizedPath,
        kind: "unique",
        overlapLines: 0,
        totalLines: interval.kind === "range" ? interval.totalLines : null,
        hasDuplicate: false,
        interval,
      };
    }

    if (interval.kind === "full") {
      existing.hasFullRead = true;
      return {
        normalizedPath,
        kind: "duplicate",
        overlapLines: 0,
        totalLines: null,
        hasDuplicate: true,
        interval,
      };
    }

    if (existing.hasFullRead) {
      existing.intervals = mergeIntervals([
        ...existing.intervals,
        { start: interval.start, end: interval.end },
      ]);
      return {
        normalizedPath,
        kind: "duplicate",
        overlapLines: interval.totalLines,
        totalLines: interval.totalLines,
        hasDuplicate: true,
        interval,
      };
    }

    const overlapLines = computeOverlapLines(existing.intervals, {
      start: interval.start,
      end: interval.end,
    });
    existing.intervals = mergeIntervals([
      ...existing.intervals,
      { start: interval.start, end: interval.end },
    ]);

    if (overlapLines === 0) {
      return {
        normalizedPath,
        kind: "paginated",
        overlapLines: 0,
        totalLines: interval.totalLines,
        hasDuplicate: false,
        interval,
      };
    }

    if (overlapLines >= interval.totalLines) {
      return {
        normalizedPath,
        kind: "duplicate",
        overlapLines: interval.totalLines,
        totalLines: interval.totalLines,
        hasDuplicate: true,
        interval,
      };
    }

    return {
      normalizedPath,
      kind: "partial",
      overlapLines,
      totalLines: interval.totalLines,
      hasDuplicate: true,
      interval,
    };
  }
}
