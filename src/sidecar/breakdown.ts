import { join } from "node:path";
import { analyzeSession, type SessionAnalysis } from "../core/analyzer.ts";
import {
  analyzeContextBreakdown,
  selectLatestSnapshotBlob,
  type ContextBreakdown,
  type ContextStepRef,
} from "../core/context-breakdown.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import { parseToolStep, type ToolStepRecord } from "../core/steps.ts";
import { extractPlannerStepTimestamps } from "../core/turn-timestamps.ts";
import {
  loadConversationLiveNode,
  statDbSignatureNode,
  type DbFileSignature,
  type LiveConversationRaw,
  type LoadConversationLiveOptions,
} from "../storage/node-sqlite.ts";

export const MAX_BREAKDOWN_CACHE_ENTRIES = 10;

export interface DecodedSessionWithBreakdown {
  analysis: SessionAnalysis;
  toolSteps: ToolStepRecord[];
  breakdown: ContextBreakdown;
  subagentType: string | null;
  taskTitle: string | null;
}

/**
 * Decodes `gen_metadata`, `steps`, `SessionAnalysis`, and `ContextBreakdown` in one pass
 * from a single WAL snapshot read (without decoding `gN` twice).
 */
export function decodeSessionWithBreakdown(
  conversationId: string,
  raw: LiveConversationRaw,
  fileMtimeMs: number,
  title?: string,
): DecodedSessionWithBreakdown {
  const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
  const toolSteps: ToolStepRecord[] = [];
  const steps: ContextStepRef[] = [];
  for (const r of raw.stepRows) {
    const toolStep = parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload);
    if (toolStep) toolSteps.push(toolStep);
    steps.push({ stepIdx: r.idx, stepType: r.step_type, toolStep });
  }

  const analysis = analyzeSession(
    {
      conversationId,
      title: title || conversationId.slice(0, 8),
      lastModifiedTime: new Date(fileMtimeMs).toISOString(),
    },
    genTurns,
    toolSteps,
    { plannerTimestamps: extractPlannerStepTimestamps(raw.stepRows) },
  );

  const chosen = selectLatestSnapshotBlob(raw.genRows);
  const chosenTurn = chosen
    ? genTurns.find((g) => g.genIdx === chosen.idx)
    : genTurns[genTurns.length - 1];
  const breakdown = analyzeContextBreakdown({
    analysis,
    lastGenBlob: chosen?.data ?? raw.lastGenBlob,
    steps,
    genIdx: chosen?.idx ?? chosenTurn?.genIdx ?? null,
    contextLimitTokens: chosenTurn?.contextLimitTokens,
  });

  const subagentType =
    genTurns.find((g) => g.subagentType)?.subagentType ?? raw.subagentMeta?.agentName ?? null;
  const taskTitle = raw.subagentMeta?.taskTitle ?? null;
  return { analysis, toolSteps, breakdown, subagentType, taskTitle };
}

export interface ContextBreakdownRequest {
  conversationId?: string;
  forceRefresh?: boolean;
}

export interface SidecarContextBreakdownResponse {
  breakdown: ContextBreakdown | null;
  signature: string | null;
  turnCount: number;
  computedAtMs: number;
  cached: boolean;
  error?: string;
}

export interface ContextBreakdownCacheStats {
  parses: number;
  cacheHits: number;
}

export interface ContextBreakdownDeps {
  statDbSignature: (dbPath: string) => DbFileSignature | null;
  loadConversationLive: (
    dir: string,
    conversationId: string,
    snapDir?: string,
    options?: LoadConversationLiveOptions,
  ) => LiveConversationRaw | null;
}

interface CachedBreakdownEntry {
  conversationId: string;
  signature: string;
  response: SidecarContextBreakdownResponse;
}

function buildCacheKey(conversationId: string, signature: string): string {
  return `${conversationId}\0${signature}`;
}

function buildErrorResponse(
  error: string,
  nowMs: number,
  signature: string | null = null,
): SidecarContextBreakdownResponse {
  return {
    breakdown: null,
    signature,
    turnCount: 0,
    computedAtMs: nowMs,
    cached: false,
    error,
  };
}

/**
 * On-demand context composition breakdown service with bounded LRU cache
 * keyed by `(conversationId, dbSignature)`. Never invoked on `/api/state` polling.
 */
export class ContextBreakdownService {
  private readonly deps: ContextBreakdownDeps;
  private readonly cache = new Map<string, CachedBreakdownEntry>();
  private readonly stats: ContextBreakdownCacheStats = { parses: 0, cacheHits: 0 };

  constructor(
    private readonly conversationsDir: string,
    private readonly snapDir?: string,
    deps?: Partial<ContextBreakdownDeps>,
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignatureNode,
      loadConversationLive: deps?.loadConversationLive ?? loadConversationLiveNode,
    };
  }

  getStats(): ContextBreakdownCacheStats {
    return { ...this.stats };
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  private evictConversationEntries(conversationId: string): void {
    for (const [key, entry] of this.cache.entries()) {
      if (entry.conversationId === conversationId) {
        this.cache.delete(key);
      }
    }
  }

  private putCached(entry: CachedBreakdownEntry): void {
    this.evictConversationEntries(entry.conversationId);
    const key = buildCacheKey(entry.conversationId, entry.signature);
    while (this.cache.size >= MAX_BREAKDOWN_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, entry);
  }

  getContextBreakdown(
    req: ContextBreakdownRequest = {},
    nowMs = Date.now(),
  ): SidecarContextBreakdownResponse {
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

    const cacheKey = buildCacheKey(conversationId, sig.signature);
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

    const { breakdown, analysis } = decodeSessionWithBreakdown(
      conversationId,
      raw,
      Math.max(sig.fileMtimeMs, raw.fileMtimeMs),
    );

    const response: SidecarContextBreakdownResponse = {
      breakdown,
      signature: effectiveSignature,
      turnCount: analysis.turnCount,
      computedAtMs: nowMs,
      cached: false,
    };

    this.putCached({
      conversationId,
      signature: effectiveSignature,
      response,
    });

    return response;
  }
}
