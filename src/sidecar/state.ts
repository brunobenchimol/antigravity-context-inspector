import type { SessionAnalysis } from "../core/analyzer.ts";
import type { TtlCurveReport } from "../core/ttl-curve.ts";
import type { RecentDbEntry, SummaryHint } from "../storage/node-sqlite.ts";
import {
  CACHE_TTL_MS,
  DEFAULT_CONTEXT_LIMIT,
  classifyContextZone,
  computeContextUsageRatio,
  computeIdleMs,
  computeLastActivityMs,
  computeLatestStepTs,
  computeLiveSessionMetrics,
  computeTtlRemainingMs,
  formatContextZoneLabel,
  type ContextZone,
  type LiveSessionMetrics,
} from "../core/live-metrics.ts";

export {
  CACHE_TTL_MS,
  DEFAULT_CONTEXT_LIMIT,
  classifyContextZone,
  computeContextUsageRatio,
  computeIdleMs,
  computeLastActivityMs,
  computeLatestStepTs,
  computeLiveSessionMetrics,
  computeTtlRemainingMs,
  formatContextZoneLabel,
  type ContextZone,
  type LiveSessionMetrics,
};

export const ACTIVE_SESSION_WINDOW_MS = 60 * 60_000;
export const MAX_ACTIVE_SESSIONS = 5;

export interface SessionCandidate {
  conversationId: string;
  title: string;
  mtimeMs: number;
  workspaces: string[];
  subagentCount?: number;
}

export interface RecentSessionItem {
  conversationId: string;
  title: string;
  mtimeMs: number;
  subagentCount: number;
}

export interface ActiveSessionSummary {
  conversationId: string;
  title: string;
  modelLabel: string;
  currentContextTokens: number;
  contextLimit: number;
  zone: ContextZone;
  lastActivityMs: number;
  ttlRemainingMs: number;
  idleMs: number;
  cacheHitRatio: number;
  lastTurnCacheRatio: number;
  turnCount: number;
}

export interface StateRequest {
  conversationId?: string;
  workspaceUris?: string[];
  activeConversationId?: string;
  preloadProbe?: {
    href: string;
    sidecarKeys: string[];
    agentKeys: string[];
  };
}

export interface SidecarStateResponse {
  session: SessionAnalysis | null;
  workspaceRoot: string | null;
  contextLimit: number;
  currentContextTokens: number;
  zone: ContextZone;
  lastActivityMs: number;
  ttlRemainingMs: number;
  workspaceMatched: boolean;
  primaryModel: string | null;
  parentConversationId: string | null;
  agentName: string | null;
  taskTitle: string | null;
  rootConversationId: string;
  rootSubagentCount: number;
  rootSignature: string | null;
  recentSessions: RecentSessionItem[];
  activeSessions: ActiveSessionSummary[];
  updatedAtMs: number;
}

export interface TtlCurveRequest {
  modelFilter?: string;
  workspaceFilter?: string;
  forceRefresh?: boolean;
}

export interface SidecarTtlCurveResponse {
  report: TtlCurveReport;
  models: string[];
  workspaces: string[];
  skippedErrors: number;
  computedAtMs: number;
}

const NOISE_SEGMENTS = ["/.gemini/", "/appdata/", "/.cache/", "/.config/", "/tmp/", "/temp/"];

export function cleanDisplayPath(raw: string): string {
  let s = raw.trim();
  if (s.toLowerCase().startsWith("file://")) {
    try {
      s = decodeURIComponent(s.replace(/^file:\/\/\/?/i, ""));
    } catch {
      s = s.replace(/^file:\/\/\/?/i, "");
    }
  }
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
  return s;
}

export function normalizePathLike(raw: string): string {
  return cleanDisplayPath(raw).toLowerCase();
}

function isAbsoluteFilePath(raw: string): boolean {
  const s = raw.trim();
  return /^([a-zA-Z]:[\\/]|\/[^/\s]|file:\/\/)/i.test(s);
}

function isNoisePath(cleanedPath: string): boolean {
  const lower = `/${cleanedPath.toLowerCase()}/`;
  return NOISE_SEGMENTS.some((seg) => lower.includes(seg));
}

function isBareHomeDir(cleanedPath: string): boolean {
  return /^([a-zA-Z]:\/users\/[^/]+|\/home\/[^/]+|\/users\/[^/]+)$/i.test(cleanedPath);
}

function joinParts(parts: string[]): string {
  const joined = parts.join("/");
  return /^[a-zA-Z]:/.test(joined) ? joined : `/${joined}`;
}

function inferProjectRoot(cleanedTargets: string[]): string | null {
  const dirLists: string[][] = [];
  for (const t of cleanedTargets) {
    const parts = t.split("/").filter(Boolean);
    if (parts.length < 2) continue;
    dirLists.push(parts.slice(0, -1));
  }
  if (dirLists.length === 0) return null;

  const first = dirLists[0]!;
  let commonLen = first.length;
  for (let i = 1; i < dirLists.length; i++) {
    const cur = dirLists[i]!;
    const max = Math.min(commonLen, cur.length);
    let j = 0;
    while (j < max && first[j]!.toLowerCase() === cur[j]!.toLowerCase()) j++;
    commonLen = j;
  }

  if (commonLen >= 2) {
    const candidate = joinParts(first.slice(0, commonLen));
    if (!isBareHomeDir(candidate)) return candidate;
  }

  // Fallback por maioria: evita que 1 arquivo fora do projeto colapse a raiz para %HOME%
  const counts = new Map<string, { display: string; depth: number; count: number }>();
  for (const parts of dirLists) {
    for (let depth = 3; depth <= parts.length; depth++) {
      const display = joinParts(parts.slice(0, depth));
      if (isBareHomeDir(display)) continue;
      const key = display.toLowerCase();
      const prev = counts.get(key);
      if (prev) {
        prev.count += 1;
      } else {
        counts.set(key, { display, depth, count: 1 });
      }
    }
  }

  const threshold = Math.max(1, Math.ceil(dirLists.length * 0.6));
  let best: { display: string; depth: number; count: number } | null = null;
  for (const entry of counts.values()) {
    if (entry.count < threshold) continue;
    if (!best || entry.depth > best.depth || (entry.depth === best.depth && entry.count > best.count)) {
      best = entry;
    }
  }
  return best ? best.display : null;
}

export function resolveWorkspaceRoot(
  sessionWorkspaces: string[],
  activeWorkspaceUris: string[],
  toolTargets: string[],
): string | null {
  const firstWs = sessionWorkspaces.map(cleanDisplayPath).find((w) => w.length > 0 && !isBareHomeDir(w));
  if (firstWs) return firstWs;

  const projectTargets = toolTargets
    .filter(isAbsoluteFilePath)
    .map(cleanDisplayPath)
    .filter((p) => !isNoisePath(p));

  for (const uri of activeWorkspaceUris) {
    const root = cleanDisplayPath(uri);
    if (!root || isBareHomeDir(root)) continue;
    const lowerRoot = root.toLowerCase();
    if (projectTargets.some((p) => p.toLowerCase().startsWith(`${lowerRoot}/`))) {
      return root;
    }
  }

  const inferred = inferProjectRoot(projectTargets);
  if (inferred) return inferred;

  const fallbackUri = activeWorkspaceUris.map(cleanDisplayPath).find((w) => w.length > 0);
  return fallbackUri ?? null;
}

export function toWorkspaceRelative(target: string, workspaceRoot: string | null): string {
  if (!target || !workspaceRoot || !isAbsoluteFilePath(target)) return target;

  const normTarget = cleanDisplayPath(target);
  const normRoot = cleanDisplayPath(workspaceRoot);
  const lowerTarget = normTarget.toLowerCase();
  const lowerRoot = normRoot.toLowerCase();

  if (lowerTarget === lowerRoot) return ".";
  if (lowerTarget.startsWith(`${lowerRoot}/`)) {
    return normTarget.slice(normRoot.length + 1);
  }
  return normTarget;
}

export function selectTargetSession(
  candidates: SessionCandidate[],
  opts: { conversationId?: string; activeConversationId?: string; workspaceUris?: string[] },
): { chosen: SessionCandidate | null; workspaceMatched: boolean } {
  if (candidates.length === 0) return { chosen: null, workspaceMatched: false };

  const requestedId = opts.conversationId || opts.activeConversationId;
  if (requestedId) {
    const exact = candidates.find(
      (c) => c.conversationId === requestedId || c.conversationId.startsWith(requestedId),
    );
    if (exact) return { chosen: exact, workspaceMatched: false };
  }

  const normalizedUris = (opts.workspaceUris ?? []).map(normalizePathLike).filter(Boolean);
  if (normalizedUris.length > 0) {
    const byWs = candidates.find((c) =>
      c.workspaces.some((w) => {
        const nw = normalizePathLike(w);
        return normalizedUris.some((u) => u === nw || u.startsWith(`${nw}/`) || nw.startsWith(`${u}/`));
      }),
    );
    if (byWs) return { chosen: byWs, workspaceMatched: true };
  }

  return { chosen: candidates[0] ?? null, workspaceMatched: false };
}

export interface TtlCurveSessionInput {
  analysis: SessionAnalysis;
  workspaceRoot: string | null;
  hintWorkspaces: string[];
}

/** Collects sorted unique model labels and workspace roots across analyzed sessions. */
export function collectTtlCurveFilterOptions(entries: TtlCurveSessionInput[]): {
  models: string[];
  workspaces: string[];
} {
  const modelSet = new Set<string>();
  const workspaceMap = new Map<string, string>();
  for (const item of entries) {
    for (const turn of item.analysis.turns) {
      if (turn.modelLabel && turn.modelLabel !== "unknown") {
        modelSet.add(turn.modelLabel);
      }
    }
    if (item.workspaceRoot) {
      const display = cleanDisplayPath(item.workspaceRoot);
      const key = normalizePathLike(display);
      if (key && !workspaceMap.has(key)) {
        workspaceMap.set(key, display);
      }
    }
  }
  return {
    models: Array.from(modelSet).sort((a, b) => a.localeCompare(b)),
    workspaces: Array.from(workspaceMap.values()).sort((a, b) => a.localeCompare(b)),
  };
}

/** Filters analyzed sessions by workspace root or summary workspace hints. */
export function filterTtlCurveSessions(
  entries: TtlCurveSessionInput[],
  workspaceFilter?: string,
): { workspaceLabel: string; analyses: SessionAnalysis[] } {
  const rawWs = workspaceFilter?.trim() ?? "";
  const active = rawWs.length > 0 && rawWs.toLowerCase() !== "all";
  if (!active) {
    return { workspaceLabel: "ALL", analyses: entries.map((e) => e.analysis) };
  }

  const needle = normalizePathLike(rawWs);
  const analyses = entries
    .filter((item) => {
      if (item.workspaceRoot) {
        const normRoot = normalizePathLike(item.workspaceRoot);
        if (normRoot === needle || normRoot.includes(needle)) return true;
      }
      return item.hintWorkspaces.some((w) => {
        const nw = normalizePathLike(w);
        return nw === needle || nw.includes(needle);
      });
    })
    .map((item) => item.analysis);

  return { workspaceLabel: rawWs, analyses };
}

export function buildChildCountsByParent(hints: Map<string, SummaryHint>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const hint of hints.values()) {
    if (hint.parentConversationId) {
      counts.set(hint.parentConversationId, (counts.get(hint.parentConversationId) ?? 0) + 1);
    }
  }
  return counts;
}

export function findHintByIdOrPrefix(
  hints: Map<string, SummaryHint>,
  query: string,
): SummaryHint | undefined {
  const exact = hints.get(query);
  if (exact) return exact;
  for (const hint of hints.values()) {
    if (hint.conversationId.startsWith(query)) return hint;
  }
  return undefined;
}

export function buildEmptyStateResponse(
  recentSessions: RecentSessionItem[],
  nowMs: number,
): SidecarStateResponse {
  return {
    session: null,
    workspaceRoot: null,
    contextLimit: DEFAULT_CONTEXT_LIMIT,
    currentContextTokens: 0,
    zone: "SAUDAVEL",
    lastActivityMs: 0,
    ttlRemainingMs: 0,
    workspaceMatched: false,
    primaryModel: null,
    parentConversationId: null,
    agentName: null,
    taskTitle: null,
    rootConversationId: "",
    rootSubagentCount: 0,
    rootSignature: null,
    recentSessions,
    activeSessions: [],
    updatedAtMs: nowMs,
  };
}

export function resolveStateCandidates(
  rootDbs: RecentDbEntry[],
  hints: Map<string, SummaryHint>,
  childCounts: Map<string, number>,
  req: StateRequest,
  nowMs: number,
): {
  candidates: SessionCandidate[];
  recentSessions: RecentSessionItem[];
  chosen: SessionCandidate | null;
  workspaceMatched: boolean;
} {
  const candidates: SessionCandidate[] = rootDbs.map((entry) => {
    const hint = hints.get(entry.conversationId);
    return {
      conversationId: entry.conversationId,
      title: hint?.title || entry.conversationId.slice(0, 8),
      mtimeMs: entry.mtimeMs,
      workspaces: hint?.workspaces ?? [],
      subagentCount: childCounts.get(entry.conversationId) ?? 0,
    };
  });

  const targetId = req.conversationId || req.activeConversationId;
  const targetHint = targetId ? findHintByIdOrPrefix(hints, targetId) : undefined;
  const resolvedTargetId = targetHint?.conversationId ?? targetId;
  const targetParentId = targetHint?.parentConversationId || null;

  if (resolvedTargetId && targetParentId) {
    if (!candidates.some((c) => c.conversationId === targetParentId)) {
      const parentHint = hints.get(targetParentId);
      candidates.unshift({
        conversationId: targetParentId,
        title: parentHint?.title || targetParentId.slice(0, 8),
        mtimeMs: nowMs,
        workspaces: parentHint?.workspaces ?? [],
        subagentCount: childCounts.get(targetParentId) ?? 0,
      });
    }
    const recentSessions: RecentSessionItem[] = candidates.slice(0, 20).map((c) => ({
      conversationId: c.conversationId,
      title: c.title,
      mtimeMs: c.mtimeMs,
      subagentCount: c.subagentCount ?? 0,
    }));
    const chosen: SessionCandidate = {
      conversationId: resolvedTargetId,
      title: targetHint?.title || targetHint?.taskTitle || targetHint?.agentName || resolvedTargetId.slice(0, 8),
      mtimeMs: nowMs,
      workspaces: targetHint?.workspaces ?? [],
      subagentCount: 0,
    };
    return { candidates, recentSessions, chosen, workspaceMatched: false };
  }

  if (
    resolvedTargetId &&
    !candidates.some((c) => c.conversationId === resolvedTargetId || c.conversationId.startsWith(resolvedTargetId))
  ) {
    candidates.unshift({
      conversationId: resolvedTargetId,
      title: targetHint?.title || resolvedTargetId.slice(0, 8),
      mtimeMs: nowMs,
      workspaces: targetHint?.workspaces ?? [],
      subagentCount: childCounts.get(resolvedTargetId) ?? 0,
    });
  }

  const recentSessions: RecentSessionItem[] = candidates.slice(0, 20).map((c) => ({
    conversationId: c.conversationId,
    title: c.title,
    mtimeMs: c.mtimeMs,
    subagentCount: c.subagentCount ?? 0,
  }));

  const { chosen, workspaceMatched } = selectTargetSession(candidates, {
    conversationId: req.conversationId,
    workspaceUris: req.workspaceUris,
    activeConversationId: req.activeConversationId,
  });

  return { candidates, recentSessions, chosen, workspaceMatched };
}