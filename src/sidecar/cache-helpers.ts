import type { SessionAnalysis } from "../core/analyzer.ts";
import { DEFAULT_CONTEXT_LIMIT, computeLiveSessionMetrics } from "../core/live-metrics.ts";
import type { DbFileSignature, RecentDbEntry, SummaryHint } from "../storage/node-sqlite.ts";
import {
  ACTIVE_SESSION_WINDOW_MS,
  MAX_ACTIVE_SESSIONS,
  type ActiveSessionSummary,
} from "./state.ts";

export interface CachedSidecarSession {
  conversationId: string;
  signature: string;
  fileMtimeMs: number;
  analysis: SessionAnalysis | null;
  loadError: boolean;
  contextLimit: number;
  lastActivityMs: number;
  toolTargets: string[];
  workspaceRoot: string | null;
  hintWorkspacesKey: string;
  subagentType: string | null;
  taskTitle: string | null;
}

export function buildFailedSessionEntry(
  conversationId: string,
  sig: DbFileSignature,
  hintWorkspacesKey: string,
  loadError: boolean,
): CachedSidecarSession {
  return {
    conversationId,
    signature: sig.signature,
    fileMtimeMs: sig.fileMtimeMs,
    analysis: null,
    loadError,
    contextLimit: DEFAULT_CONTEXT_LIMIT,
    lastActivityMs: sig.fileMtimeMs,
    toolTargets: [],
    workspaceRoot: null,
    hintWorkspacesKey,
    subagentType: null,
    taskTitle: null,
  };
}

export function buildActiveSessionsList(params: {
  recentDbs: RecentDbEntry[];
  hints: Map<string, SummaryHint>;
  chosenLoaded: CachedSidecarSession | null;
  cachedIds: ReadonlySet<string>;
  loadSession: (
    conversationId: string,
    hints: Map<string, SummaryHint>,
    knownSig?: DbFileSignature,
  ) => CachedSidecarSession | null;
  nowMs: number;
}): ActiveSessionSummary[] {
  const { recentDbs, hints, chosenLoaded, cachedIds, loadSession, nowMs } = params;
  const inspected = new Map<string, CachedSidecarSession>();

  for (const entry of recentDbs) {
    const withinWindow = nowMs - entry.mtimeMs <= ACTIVE_SESSION_WINDOW_MS;
    if (!withinWindow && !cachedIds.has(entry.conversationId)) continue;

    const loaded = loadSession(entry.conversationId, hints, {
      signature: entry.signature,
      fileMtimeMs: entry.mtimeMs,
    });
    if (loaded) inspected.set(entry.conversationId, loaded);
  }

  if (
    chosenLoaded &&
    !inspected.has(chosenLoaded.conversationId) &&
    !hints.get(chosenLoaded.conversationId)?.parentConversationId
  ) {
    inspected.set(chosenLoaded.conversationId, chosenLoaded);
  }

  const active: ActiveSessionSummary[] = [];
  for (const item of inspected.values()) {
    if (!item.analysis || item.analysis.turnCount === 0) continue;
    const metrics = computeLiveSessionMetrics({
      analysis: item.analysis,
      contextLimit: item.contextLimit,
      lastActivityMs: item.lastActivityMs,
      nowMs,
    });
    if (metrics.idleMs > ACTIVE_SESSION_WINDOW_MS) continue;

    active.push({
      conversationId: item.conversationId,
      title: hints.get(item.conversationId)?.title || item.analysis.title,
      modelLabel: metrics.activeModel,
      currentContextTokens: metrics.currentContextTokens,
      contextLimit: metrics.contextLimit,
      zone: metrics.zone,
      lastActivityMs: metrics.lastActivityMs,
      ttlRemainingMs: metrics.ttlRemainingMs,
      idleMs: metrics.idleMs,
      cacheHitRatio: metrics.globalCacheHitRatio,
      lastTurnCacheRatio: metrics.lastTurnCacheHitRatio,
      turnCount: metrics.turnCount,
    });
  }

  return active
    .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
    .slice(0, MAX_ACTIVE_SESSIONS);
}
