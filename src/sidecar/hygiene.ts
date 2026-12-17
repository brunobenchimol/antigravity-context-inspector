import { join } from "node:path";
import { buildSessionHygiene, type SessionHygieneReport } from "../core/session-hygiene.ts";
import {
  loadConversationLiveNode,
  statDbSignatureNode,
  type DbFileSignature,
  type LiveConversationRaw,
  type LoadConversationLiveOptions,
} from "../storage/node-sqlite.ts";
import { decodeSessionWithBreakdown } from "./breakdown.ts";

export const MAX_HYGIENE_CACHE_ENTRIES = 10;

export interface SessionHygieneRequest {
  conversationId?: string;
  forceRefresh?: boolean;
  domainPath?: string;
  workspaceUris?: string[];
}

export interface SidecarSessionHygieneResponse {
  report: SessionHygieneReport | null;
  signature: string | null;
  turnCount: number;
  computedAtMs: number;
  cached: boolean;
  error?: string;
}

export interface SessionHygieneCacheStats {
  parses: number;
  cacheHits: number;
}

export interface SessionHygieneHint {
  title?: string;
  workspaceUris?: string[];
}

export interface SessionHygieneDeps {
  statDbSignature: (dbPath: string) => DbFileSignature | null;
  loadConversationLive: (
    dir: string,
    conversationId: string,
    snapDir?: string,
    options?: LoadConversationLiveOptions,
  ) => LiveConversationRaw | null;
  resolveHint?: (conversationId: string) => SessionHygieneHint | null;
}

interface CachedHygieneEntry {
  conversationId: string;
  signature: string;
  response: SidecarSessionHygieneResponse;
}

function buildCacheKey(conversationId: string, signature: string, domainPath: string): string {
  return `${conversationId}\0${signature}\0${domainPath}`;
}

function buildErrorResponse(
  error: string,
  nowMs: number,
  signature: string | null = null,
): SidecarSessionHygieneResponse {
  return {
    report: null,
    signature,
    turnCount: 0,
    computedAtMs: nowMs,
    cached: false,
    error,
  };
}

/**
 * On-demand Session Hygiene service with bounded LRU cache (10 sessions)
 * keyed by `(conversationId, dbSignature, domainPath)`. Never invoked on `/api/state` or `getTtlCurve()`.
 */
export class SessionHygieneService {
  private readonly deps: SessionHygieneDeps;
  private readonly cache = new Map<string, CachedHygieneEntry>();
  private readonly stats: SessionHygieneCacheStats = { parses: 0, cacheHits: 0 };

  constructor(
    private readonly conversationsDir: string,
    private readonly snapDir?: string,
    deps?: Partial<SessionHygieneDeps>,
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignatureNode,
      loadConversationLive: deps?.loadConversationLive ?? loadConversationLiveNode,
      resolveHint: deps?.resolveHint,
    };
  }

  getStats(): SessionHygieneCacheStats {
    return { ...this.stats };
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  private evictConversationEntries(conversationId: string, keepSignature?: string): void {
    for (const [key, entry] of this.cache.entries()) {
      if (entry.conversationId === conversationId && entry.signature !== keepSignature) {
        this.cache.delete(key);
      }
    }
  }

  private putCached(key: string, entry: CachedHygieneEntry): void {
    this.evictConversationEntries(entry.conversationId, entry.signature);
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    while (this.cache.size >= MAX_HYGIENE_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, entry);
  }

  getSessionHygiene(
    req: SessionHygieneRequest = {},
    nowMs = Date.now(),
  ): SidecarSessionHygieneResponse {
    const conversationId = req.conversationId?.trim() ?? "";
    if (!conversationId) {
      return buildErrorResponse("conversationId is required", nowMs);
    }

    const dbPath = join(this.conversationsDir, `${conversationId}.db`);
    const sig = this.deps.statDbSignature(dbPath);
    if (!sig) {
      this.evictConversationEntries(conversationId);
      return buildErrorResponse("Conversation database not found", nowMs);
    }

    const domainPath = req.domainPath?.trim() ?? "";
    const cacheKey = buildCacheKey(conversationId, sig.signature, domainPath);
    if (!req.forceRefresh) {
      const cached = this.cache.get(cacheKey);
      if (cached) {
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        this.stats.cacheHits += 1;
        return { ...cached.response, cached: true };
      }
    }

    this.stats.parses += 1;
    let raw: LiveConversationRaw | null = null;
    try {
      raw = this.deps.loadConversationLive(this.conversationsDir, conversationId, this.snapDir, {
        includeLastGenBlob: true,
      });
    } catch {
      return buildErrorResponse("Failed to read conversation snapshot", nowMs, sig.signature);
    }

    if (!raw) {
      return buildErrorResponse("Failed to read conversation snapshot", nowMs, sig.signature);
    }

    const effectiveSignature = raw.signature || sig.signature;
    if (raw.genRows.length === 0) {
      return buildErrorResponse("No generation metadata recorded yet", nowMs, effectiveSignature);
    }

    const hint = this.deps.resolveHint?.(conversationId) ?? null;
    const workspaceUris =
      hint?.workspaceUris && hint.workspaceUris.length > 0
        ? hint.workspaceUris
        : req.workspaceUris ?? [];

    const { analysis, toolSteps, breakdown } = decodeSessionWithBreakdown(
      conversationId,
      raw,
      Math.max(sig.fileMtimeMs, raw.fileMtimeMs),
      hint?.title,
    );

    const report = buildSessionHygiene(analysis, toolSteps, breakdown, {
      workspaceUris,
      ...(domainPath ? { domainPath } : {}),
    });

    const response: SidecarSessionHygieneResponse = {
      report,
      signature: effectiveSignature,
      turnCount: analysis.turnCount,
      computedAtMs: nowMs,
      cached: false,
    };

    const effectiveCacheKey = buildCacheKey(conversationId, effectiveSignature, domainPath);
    this.putCached(effectiveCacheKey, {
      conversationId,
      signature: effectiveSignature,
      response,
    });

    return response;
  }
}
