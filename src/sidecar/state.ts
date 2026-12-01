import type { SessionAnalysis } from "../core/analyzer.ts";

export const CACHE_TTL_MS = 300_000;

export type ContextZone = "SAUDAVEL" | "APROXIMANDO_200K" | "LONG_CONTEXT" | "EVICTION_RISK";

export interface SessionCandidate {
  conversationId: string;
  title: string;
  mtimeMs: number;
  workspaces: string[];
}

export interface SidecarStateResponse {
  session: SessionAnalysis | null;
  contextLimit: number;
  currentContextTokens: number;
  zone: ContextZone;
  lastActivityMs: number;
  ttlRemainingMs: number;
  workspaceMatched: boolean;
  recentSessions: Array<{
    conversationId: string;
    title: string;
    mtimeMs: number;
  }>;
  updatedAtMs: number;
}

export function normalizePathLike(raw: string): string {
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
  return s.toLowerCase();
}

export function classifyContextZone(tokens: number): ContextZone {
  if (tokens >= 300_000) return "EVICTION_RISK";
  if (tokens >= 200_000) return "LONG_CONTEXT";
  if (tokens >= 160_000) return "APROXIMANDO_200K";
  return "SAUDAVEL";
}

export function computeTtlRemainingMs(lastActivityMs: number, nowMs = Date.now()): number {
  if (lastActivityMs <= 0) return 0;
  return Math.max(0, CACHE_TTL_MS - Math.max(0, nowMs - lastActivityMs));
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