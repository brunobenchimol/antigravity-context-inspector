import type { SessionAnalysis } from "./analyzer.ts";
import type { ToolStepRecord } from "./steps.ts";

export const CACHE_TTL_MS = 300_000;
export const LONG_CONTEXT_THRESHOLD = 200_000;
export const DEFAULT_CONTEXT_LIMIT = 1_000_000;

export type ContextZone = "SAUDAVEL" | "APROXIMANDO_200K" | "LONG_CONTEXT" | "EVICTION_RISK";

export interface LiveSessionMetrics {
  currentContextTokens: number;
  contextLimit: number;
  contextRatio: number;
  zone: ContextZone;
  zoneLabel: string;
  lastActivityMs: number;
  ttlRemainingMs: number;
  idleMs: number;
  activeModel: string;
  globalCacheHitRatio: number;
  lastTurnCacheHitRatio: number;
  turnCount: number;
}

export function classifyContextZone(tokens: number): ContextZone {
  if (tokens >= 300_000) return "EVICTION_RISK";
  if (tokens >= 200_000) return "LONG_CONTEXT";
  if (tokens >= 160_000) return "APROXIMANDO_200K";
  return "SAUDAVEL";
}

export function formatContextZoneLabel(zone: ContextZone): string {
  switch (zone) {
    case "EVICTION_RISK":
      return "EVICTION >=300k";
    case "LONG_CONTEXT":
      return "LONG-CTX >=200k";
    case "APROXIMANDO_200K":
      return "NEAR 200K";
    case "SAUDAVEL":
      return "HEALTHY";
  }
}

export function computeTtlRemainingMs(lastActivityMs: number, nowMs = Date.now()): number {
  if (lastActivityMs <= 0) return 0;
  return Math.max(0, CACHE_TTL_MS - Math.max(0, nowMs - lastActivityMs));
}

export function computeIdleMs(lastActivityMs: number, nowMs = Date.now()): number {
  if (lastActivityMs <= 0) return 0;
  return Math.max(0, nowMs - lastActivityMs);
}

export function computeLatestStepTs(
  toolSteps: ReadonlyArray<Pick<ToolStepRecord, "createdAtMs" | "completedAtMs">>,
): number {
  let latest = 0;
  for (const st of toolSteps) {
    const ts = st.completedAtMs ?? st.createdAtMs ?? 0;
    if (ts > latest) latest = ts;
  }
  return latest;
}

export function computeLastActivityMs(latestStepTs: number, fileMtimeMs: number): number {
  return Math.max(latestStepTs, fileMtimeMs);
}

export function computeContextUsageRatio(
  currentTokens: number,
  contextLimit = DEFAULT_CONTEXT_LIMIT,
): number {
  const limit = contextLimit > 0 ? contextLimit : DEFAULT_CONTEXT_LIMIT;
  return Math.max(0, currentTokens) / limit;
}

export function computeLiveSessionMetrics(opts: {
  analysis: SessionAnalysis | null;
  contextLimit?: number;
  lastActivityMs: number;
  nowMs?: number;
}): LiveSessionMetrics {
  const nowMs = opts.nowMs ?? Date.now();
  const analysis = opts.analysis;
  const lastTurn = analysis && analysis.turns.length > 0 ? analysis.turns[analysis.turns.length - 1] : undefined;
  const currentContextTokens = lastTurn?.totalInputTokens ?? 0;
  const contextLimit =
    opts.contextLimit && opts.contextLimit > 0 ? opts.contextLimit : DEFAULT_CONTEXT_LIMIT;
  const zone = classifyContextZone(currentContextTokens);
  const lastTurnCacheHitRatio =
    lastTurn && lastTurn.totalInputTokens > 0
      ? lastTurn.cacheReadTokens / lastTurn.totalInputTokens
      : 0;

  return {
    currentContextTokens,
    contextLimit,
    contextRatio: computeContextUsageRatio(currentContextTokens, contextLimit),
    zone,
    zoneLabel: formatContextZoneLabel(zone),
    lastActivityMs: opts.lastActivityMs,
    ttlRemainingMs: computeTtlRemainingMs(opts.lastActivityMs, nowMs),
    idleMs: computeIdleMs(opts.lastActivityMs, nowMs),
    activeModel: lastTurn?.modelLabel ?? "-",
    globalCacheHitRatio: analysis?.cacheHitRatio ?? 0,
    lastTurnCacheHitRatio,
    turnCount: analysis?.turnCount ?? 0,
  };
}
