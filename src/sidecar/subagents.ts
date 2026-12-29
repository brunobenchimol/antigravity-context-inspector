import { join } from "node:path";
import { analyzeSession } from "../core/analyzer.ts";
import {
  analyzeContextBreakdown,
  selectLatestSnapshotBlob,
  type ContextStepRef,
} from "../core/context-breakdown.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import {
  extractStepWindowStats,
  parseToolStep,
  type StepRowEnvelopeInput,
  type ToolStepRecord,
} from "../core/steps.ts";
import { extractPlannerStepTimestamps } from "../core/turn-timestamps.ts";
import {
  buildSubagentTree,
  type SubagentTreeNodeInput,
  type SubagentTreeReport,
} from "../core/subagent-tree.ts";
import {
  loadChildSessionSummariesNode,
  loadConversationLiveNode,
  statDbSignatureNode,
  type DbFileSignature,
  type LiveConversationRaw,
  type LoadConversationLiveOptions,
  type SessionSummary,
  type SummaryHint,
} from "../storage/node-sqlite.ts";

export const MAX_SUBAGENT_TREE_CACHE_ENTRIES = 10;

export interface SubagentTreeRequest {
  parentConversationId?: string;
  forceRefresh?: boolean;
}

export interface SidecarSubagentTreeResponse {
  tree: SubagentTreeReport | null;
  signature: string | null;
  computedAtMs: number;
  cached?: boolean;
  error?: string;
}

export interface SubagentTreeCacheStats {
  parses: number;
  cacheHits: number;
}

export interface SubagentTreeDeps {
  statDbSignature: (dbPath: string) => DbFileSignature | null;
  loadConversationLive: (
    dir: string,
    conversationId: string,
    snapDir?: string,
    options?: LoadConversationLiveOptions,
  ) => LiveConversationRaw | null;
  loadChildSessionSummaries: (
    summariesDbPathOrDataDir: string,
    parentId: string,
    snapDir?: string,
  ) => SessionSummary[];
  resolveHint?: (conversationId: string) => SummaryHint | null;
}

interface CachedSubagentTreeEntry {
  parentConversationId: string;
  signature: string;
  response: SidecarSubagentTreeResponse;
}

function buildCacheKey(parentConversationId: string, signature: string): string {
  return `${parentConversationId}\0${signature}`;
}

function buildErrorResponse(
  error: string,
  nowMs: number,
  signature: string | null = null,
): SidecarSubagentTreeResponse {
  return {
    tree: null,
    signature,
    computedAtMs: nowMs,
    cached: false,
    error,
  };
}

function toParentSummary(conversationId: string, hint: SummaryHint | null): SessionSummary {
  if (!hint) {
    return {
      conversationId,
      title: "(direto do .db)",
      stepCount: 0,
      lastModifiedTime: "",
      workspaceUris: [],
      parentConversationId: "",
    };
  }
  return {
    conversationId: hint.conversationId,
    title: hint.title || "(sem título)",
    stepCount: hint.stepCount ?? 0,
    lastModifiedTime: hint.lastModifiedTime ?? "",
    workspaceUris: hint.workspaces,
    parentConversationId: hint.parentConversationId ?? "",
    ...(hint.agentName ? { agentName: hint.agentName } : {}),
    ...(hint.taskTitle ? { taskTitle: hint.taskTitle } : {}),
  };
}

function decodeSubagentTreeNodeInput(
  summary: SessionSummary,
  raw: LiveConversationRaw,
): SubagentTreeNodeInput {
  const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
  const toolSteps: ToolStepRecord[] = [];
  const steps: ContextStepRef[] = [];
  const stepEnvelopes: StepRowEnvelopeInput[] = [];

  for (const r of raw.stepRows) {
    const toolStep = parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload);
    if (toolStep) toolSteps.push(toolStep);
    steps.push({ stepIdx: r.idx, stepType: r.step_type, toolStep });
    stepEnvelopes.push({
      stepType: r.step_type,
      status: r.status,
      hasError: r.has_error === 1,
      payload: r.step_payload,
      toolStep,
    });
  }

  const analysis = analyzeSession(
    {
      conversationId: summary.conversationId,
      title: summary.title,
      lastModifiedTime: summary.lastModifiedTime,
    },
    genTurns,
    toolSteps,
    { plannerTimestamps: extractPlannerStepTimestamps(raw.stepRows) },
  );

  const chosen = selectLatestSnapshotBlob(raw.genRows);
  const chosenTurn = chosen
    ? genTurns.find((g) => g.genIdx === chosen.idx)
    : genTurns[genTurns.length - 1];
  const contextBreakdown = analyzeContextBreakdown({
    analysis,
    lastGenBlob: chosen?.data ?? raw.lastGenBlob,
    steps,
    genIdx: chosen?.idx ?? chosenTurn?.genIdx ?? null,
    contextLimitTokens: chosenTurn?.contextLimitTokens,
  });

  const windowStats = raw.stepWindowStats ?? extractStepWindowStats(stepEnvelopes);
  const subagentType =
    genTurns.find((g) => g.subagentType)?.subagentType ??
    summary.agentName ??
    raw.subagentMeta?.agentName ??
    null;
  const taskTitle = summary.taskTitle ?? raw.subagentMeta?.taskTitle ?? null;

  return {
    summary,
    analysis,
    toolSteps,
    contextBreakdown,
    startedAtMs: windowStats.startedAtMs,
    endedAtMs: windowStats.endedAtMs,
    stepErrorCount: windowStats.stepErrorCount,
    subagentType,
    taskTitle,
  };
}

/**
 * On-demand subagent tree & rollup service with bounded LRU cache (10 roots)
 * keyed by combined WAL signature `(parentSignature + summariesSignature + childrenSignatures)`.
 * Never invoked on `/api/state` polling or `/api/ttl-curve`.
 */
export class SubagentTreeService {
  private readonly deps: SubagentTreeDeps;
  private readonly cache = new Map<string, CachedSubagentTreeEntry>();
  private readonly stats: SubagentTreeCacheStats = { parses: 0, cacheHits: 0 };

  constructor(
    private readonly conversationsDir: string,
    private readonly summariesDbPath: string,
    private readonly snapDir?: string,
    deps?: Partial<SubagentTreeDeps>,
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignatureNode,
      loadConversationLive: deps?.loadConversationLive ?? loadConversationLiveNode,
      loadChildSessionSummaries:
        deps?.loadChildSessionSummaries ?? loadChildSessionSummariesNode,
      resolveHint: deps?.resolveHint,
    };
  }

  getStats(): SubagentTreeCacheStats {
    return { ...this.stats };
  }

  getCacheSize(): number {
    return this.cache.size;
  }

  private evictParentEntries(parentConversationId: string): void {
    for (const [key, entry] of this.cache.entries()) {
      if (entry.parentConversationId === parentConversationId) {
        this.cache.delete(key);
      }
    }
  }

  private putCached(entry: CachedSubagentTreeEntry): void {
    this.evictParentEntries(entry.parentConversationId);
    const key = buildCacheKey(entry.parentConversationId, entry.signature);
    while (this.cache.size >= MAX_SUBAGENT_TREE_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    this.cache.set(key, entry);
  }

  private loadNode(summary: SessionSummary): SubagentTreeNodeInput | null {
    try {
      const raw = this.deps.loadConversationLive(
        this.conversationsDir,
        summary.conversationId,
        this.snapDir,
        { includeLastGenBlob: true },
      );
      if (!raw) return null;
      return decodeSubagentTreeNodeInput(summary, raw);
    } catch {
      return null;
    }
  }

  getSubagentTree(
    req: SubagentTreeRequest = {},
    nowMs = Date.now(),
  ): SidecarSubagentTreeResponse {
    const requestedId = req.parentConversationId?.trim() ?? "";
    if (!requestedId) {
      return buildErrorResponse("parentConversationId is required", nowMs);
    }

    const hint = this.deps.resolveHint?.(requestedId) ?? null;
    const parentId = hint?.conversationId ?? requestedId;
    const parentDbPath = join(this.conversationsDir, `${parentId}.db`);
    const parentSig = this.deps.statDbSignature(parentDbPath);
    if (!parentSig) {
      this.evictParentEntries(parentId);
      return buildErrorResponse("Parent conversation database not found", nowMs);
    }

    const sumSig = this.deps.statDbSignature(this.summariesDbPath);
    const childSummaries = this.deps.loadChildSessionSummaries(
      this.summariesDbPath,
      parentId,
      this.snapDir,
    );

    const childSigParts: string[] = [];
    for (const c of [...childSummaries].sort((a, b) =>
      a.conversationId.localeCompare(b.conversationId),
    )) {
      const cSig = this.deps.statDbSignature(
        join(this.conversationsDir, `${c.conversationId}.db`),
      );
      childSigParts.push(`${c.conversationId}:${cSig?.signature ?? "missing"}`);
    }
    const combinedSignature = `${parentSig.signature}|${sumSig?.signature ?? "nosum"}|${childSigParts.join(",")}`;

    const cacheKey = buildCacheKey(parentId, combinedSignature);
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
    const parentInput = this.loadNode(toParentSummary(parentId, hint));
    if (!parentInput) {
      return buildErrorResponse(
        "Failed to read parent conversation snapshot",
        nowMs,
        combinedSignature,
      );
    }

    const childInputs: SubagentTreeNodeInput[] = [];
    for (const childSummary of childSummaries) {
      const childInput = this.loadNode(childSummary);
      if (childInput) childInputs.push(childInput);
    }

    const tree = buildSubagentTree(parentInput, childInputs);
    const response: SidecarSubagentTreeResponse = {
      tree,
      signature: combinedSignature,
      computedAtMs: nowMs,
      cached: false,
    };

    this.putCached({
      parentConversationId: parentId,
      signature: combinedSignature,
      response,
    });

    return response;
  }
}
