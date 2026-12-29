import { join } from "node:path";
import { analyzeSession, type SessionAnalysis } from "../core/analyzer.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import {
  DEFAULT_CONTEXT_LIMIT,
  computeLastActivityMs,
  computeLatestStepTs,
  computeLiveSessionMetrics,
  computeTtlRemainingMs,
} from "../core/live-metrics.ts";
import { parseToolStep } from "../core/steps.ts";
import { extractPlannerStepTimestamps } from "../core/turn-timestamps.ts";
import { analyzeTtlCurve } from "../core/ttl-curve.ts";
import {
  listAllConversationsNode,
  listRecentConversationsNode,
  loadChildSessionSummariesNode,
  loadConversationLiveNode,
  loadSummaryHintsNode,
  statDbSignatureNode,
  type DbFileSignature,
  type LiveConversationRaw,
  type LoadConversationLiveOptions,
  type RecentDbEntry,
  type SessionSummary,
  type SummaryHint,
} from "../storage/node-sqlite.ts";
import {
  ContextBreakdownService,
  type ContextBreakdownCacheStats,
  type ContextBreakdownRequest,
  type SidecarContextBreakdownResponse,
} from "./breakdown.ts";
import {
  SessionHygieneService,
  type SessionHygieneCacheStats,
  type SessionHygieneRequest,
  type SidecarSessionHygieneResponse,
} from "./hygiene.ts";
import {
  ACTIVE_SESSION_WINDOW_MS,
  MAX_ACTIVE_SESSIONS,
  buildChildCountsByParent,
  buildEmptyStateResponse,
  collectTtlCurveFilterOptions,
  filterTtlCurveSessions,
  findHintByIdOrPrefix,
  resolveStateCandidates,
  resolveWorkspaceRoot,
  type ActiveSessionSummary,
  type SidecarStateResponse,
  type SidecarTtlCurveResponse,
  type StateRequest,
  type TtlCurveRequest,
  type TtlCurveSessionInput,
} from "./state.ts";
import {
  SubagentTreeService,
  type SidecarSubagentTreeResponse,
  type SubagentTreeCacheStats,
  type SubagentTreeRequest,
} from "./subagents.ts";

export type { StateRequest };

export interface SidecarCacheStats {
  summariesReloads: number;
  summariesCacheHits: number;
  sessionParses: number;
  sessionCacheHits: number;
}

export interface SidecarServiceDeps {
  statDbSignature: (dbPath: string) => DbFileSignature | null;
  listRecentConversations: (dir: string, limit?: number) => RecentDbEntry[];
  listAllConversations: (dir: string) => RecentDbEntry[];
  loadConversationLive: (
    dir: string,
    conversationId: string,
    snapDir?: string,
    options?: LoadConversationLiveOptions,
  ) => LiveConversationRaw | null;
  loadSummaryHints: (summariesDbPath: string, snapDir?: string) => Map<string, SummaryHint>;
  loadChildSessionSummaries: (
    summariesDbPathOrDataDir: string,
    parentId: string,
    snapDir?: string,
  ) => SessionSummary[];
}

interface CachedSummaries {
  signature: string;
  hints: Map<string, SummaryHint>;
}

interface CachedSidecarSession {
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

export class SidecarService {
  private readonly deps: SidecarServiceDeps;
  private readonly breakdownService: ContextBreakdownService;
  private readonly hygieneService: SessionHygieneService;
  private readonly subagentService: SubagentTreeService;
  private cachedSummaries: CachedSummaries | null = null;
  private readonly sessionCache = new Map<string, CachedSidecarSession>();
  private readonly stats: SidecarCacheStats = {
    summariesReloads: 0,
    summariesCacheHits: 0,
    sessionParses: 0,
    sessionCacheHits: 0,
  };

  constructor(
    private readonly conversationsDir: string,
    private readonly summariesDbPath: string,
    private readonly snapDir?: string,
    deps?: Partial<SidecarServiceDeps>,
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignatureNode,
      listRecentConversations: deps?.listRecentConversations ?? listRecentConversationsNode,
      listAllConversations: deps?.listAllConversations ?? listAllConversationsNode,
      loadConversationLive: deps?.loadConversationLive ?? loadConversationLiveNode,
      loadSummaryHints: deps?.loadSummaryHints ?? loadSummaryHintsNode,
      loadChildSessionSummaries: deps?.loadChildSessionSummaries ?? loadChildSessionSummariesNode,
    };
    this.breakdownService = new ContextBreakdownService(conversationsDir, snapDir, {
      statDbSignature: this.deps.statDbSignature,
      loadConversationLive: this.deps.loadConversationLive,
    });
    this.hygieneService = new SessionHygieneService(conversationsDir, snapDir, {
      statDbSignature: this.deps.statDbSignature,
      loadConversationLive: this.deps.loadConversationLive,
      resolveHint: (conversationId) => {
        const hint = this.getHints(false).get(conversationId);
        return hint ? { title: hint.title, workspaceUris: hint.workspaces } : null;
      },
    });
    this.subagentService = new SubagentTreeService(conversationsDir, summariesDbPath, snapDir, {
      statDbSignature: this.deps.statDbSignature,
      loadConversationLive: this.deps.loadConversationLive,
      loadChildSessionSummaries: this.deps.loadChildSessionSummaries,
      resolveHint: (idOrPrefix) => findHintByIdOrPrefix(this.getHints(false), idOrPrefix) ?? null,
    });
  }

  getStats(): SidecarCacheStats { return { ...this.stats }; }
  getBreakdownStats(): ContextBreakdownCacheStats { return this.breakdownService.getStats(); }
  getHygieneStats(): SessionHygieneCacheStats { return this.hygieneService.getStats(); }
  getSubagentStats(): SubagentTreeCacheStats { return this.subagentService.getStats(); }
  getContextBreakdown(req: ContextBreakdownRequest = {}, nowMs = Date.now()): SidecarContextBreakdownResponse {
    return this.breakdownService.getContextBreakdown(req, nowMs);
  }
  getSessionHygiene(req: SessionHygieneRequest = {}, nowMs = Date.now()): SidecarSessionHygieneResponse {
    return this.hygieneService.getSessionHygiene(req, nowMs);
  }
  getSubagentTree(req: SubagentTreeRequest = {}, nowMs = Date.now()): SidecarSubagentTreeResponse {
    return this.subagentService.getSubagentTree(req, nowMs);
  }

  private getHints(forceRefresh = false): Map<string, SummaryHint> {
    const sig = this.deps.statDbSignature(this.summariesDbPath);
    if (!sig) {
      this.cachedSummaries = null;
      return new Map();
    }
    if (!forceRefresh && this.cachedSummaries && this.cachedSummaries.signature === sig.signature) {
      this.stats.summariesCacheHits += 1;
      return this.cachedSummaries.hints;
    }
    const hints = this.deps.loadSummaryHints(this.summariesDbPath, this.snapDir);
    this.stats.summariesReloads += 1;
    this.cachedSummaries = { signature: sig.signature, hints };
    return hints;
  }

  private buildFailedEntry(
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

  private loadOrReuseSession(
    conversationId: string,
    hints: Map<string, SummaryHint>,
    knownSig?: DbFileSignature,
    forceRefresh = false,
  ): CachedSidecarSession | null {
    const sig = knownSig ?? this.deps.statDbSignature(join(this.conversationsDir, `${conversationId}.db`));
    if (!sig) {
      this.sessionCache.delete(conversationId);
      return null;
    }

    const hint = hints.get(conversationId);
    const hintWorkspaces = hint?.workspaces ?? [];
    const hintWorkspacesKey = hintWorkspaces.join("\n");
    const cached = this.sessionCache.get(conversationId);

    if (!forceRefresh && cached && cached.signature === sig.signature) {
      this.stats.sessionCacheHits += 1;
      if (cached.hintWorkspacesKey !== hintWorkspacesKey) {
        cached.workspaceRoot = resolveWorkspaceRoot(hintWorkspaces, [], cached.toolTargets);
        cached.hintWorkspacesKey = hintWorkspacesKey;
      }
      if (cached.analysis && hint?.title && cached.analysis.title !== hint.title) {
        cached.analysis = { ...cached.analysis, title: hint.title };
      }
      return cached;
    }

    this.stats.sessionParses += 1;
    try {
      const raw = this.deps.loadConversationLive(this.conversationsDir, conversationId, this.snapDir);
      if (!raw) {
        const failed = this.buildFailedEntry(conversationId, sig, hintWorkspacesKey, true);
        this.sessionCache.set(conversationId, failed);
        return failed;
      }

      const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
      const toolSteps = raw.stepRows
        .map((r) => parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload))
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const latestStepTs = computeLatestStepTs(toolSteps);
      const fileMtimeMs = Math.max(sig.fileMtimeMs, raw.fileMtimeMs);
      const lastActivityMs = computeLastActivityMs(latestStepTs, fileMtimeMs);
      const toolTargets = toolSteps.map((st) => st.target);
      const workspaceRoot = resolveWorkspaceRoot(hintWorkspaces, [], toolTargets);

      const subagentType =
        genTurns.find((g) => g.subagentType)?.subagentType ?? raw.subagentMeta?.agentName ?? null;
      const taskTitle = raw.subagentMeta?.taskTitle ?? null;

      if (genTurns.length === 0) {
        const empty: CachedSidecarSession = {
          conversationId,
          signature: sig.signature,
          fileMtimeMs,
          analysis: null,
          loadError: false,
          contextLimit: DEFAULT_CONTEXT_LIMIT,
          lastActivityMs,
          toolTargets,
          workspaceRoot,
          hintWorkspacesKey,
          subagentType,
          taskTitle,
        };
        this.sessionCache.set(conversationId, empty);
        return empty;
      }

      const title = hint?.title || conversationId.slice(0, 8);
      const analysis = analyzeSession(
        { conversationId, title, lastModifiedTime: new Date(fileMtimeMs).toISOString() },
        genTurns,
        toolSteps,
        { plannerTimestamps: extractPlannerStepTimestamps(raw.stepRows) },
      );
      const lastTurnRaw = genTurns[genTurns.length - 1];
      const entry: CachedSidecarSession = {
        conversationId,
        signature: sig.signature,
        fileMtimeMs,
        analysis,
        loadError: false,
        contextLimit: lastTurnRaw?.contextLimitTokens || DEFAULT_CONTEXT_LIMIT,
        lastActivityMs,
        toolTargets,
        workspaceRoot,
        hintWorkspacesKey,
        subagentType,
        taskTitle,
      };
      this.sessionCache.set(conversationId, entry);
      return entry;
    } catch {
      const failed = this.buildFailedEntry(conversationId, sig, hintWorkspacesKey, true);
      this.sessionCache.set(conversationId, failed);
      return failed;
    }
  }

  private buildActiveSessions(
    recentDbs: RecentDbEntry[],
    hints: Map<string, SummaryHint>,
    chosenLoaded: CachedSidecarSession | null,
    nowMs: number,
  ): ActiveSessionSummary[] {
    const inspected = new Map<string, CachedSidecarSession>();

    for (const entry of recentDbs) {
      const withinWindow = nowMs - entry.mtimeMs <= ACTIVE_SESSION_WINDOW_MS;
      if (!withinWindow && !this.sessionCache.has(entry.conversationId)) continue;

      const loaded = this.loadOrReuseSession(entry.conversationId, hints, {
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

  getState(req: StateRequest = {}, nowMs = Date.now()): SidecarStateResponse {
    const hints = this.getHints(false);
    const childCounts = buildChildCountsByParent(hints);
    const recentDbs = this.deps.listRecentConversations(this.conversationsDir, 100);
    const rootDbs = recentDbs.filter((d) => !hints.get(d.conversationId)?.parentConversationId);
    const dbById = new Map(recentDbs.map((d) => [d.conversationId, d]));

    const { recentSessions, chosen, workspaceMatched } = resolveStateCandidates(
      rootDbs,
      hints,
      childCounts,
      req,
      nowMs,
    );

    if (!chosen) return buildEmptyStateResponse(recentSessions, nowMs);

    const recentEntry = dbById.get(chosen.conversationId);
    const knownSig = recentEntry
      ? { signature: recentEntry.signature, fileMtimeMs: recentEntry.mtimeMs }
      : undefined;
    const loaded = this.loadOrReuseSession(chosen.conversationId, hints, knownSig);
    const activeSessions = this.buildActiveSessions(rootDbs, hints, loaded, nowMs);

    const chosenHint = hints.get(chosen.conversationId);
    const parentConversationId = chosenHint?.parentConversationId || null;
    const rootConversationId = parentConversationId || chosen.conversationId;
    const rootSubagentCount = childCounts.get(rootConversationId) ?? 0;
    const agentName =
      chosenHint?.agentName || (parentConversationId ? loaded?.subagentType ?? null : null) || null;
    const taskTitle = chosenHint?.taskTitle || loaded?.taskTitle || null;
    const rootSignature =
      rootConversationId === chosen.conversationId
        ? (loaded?.signature ?? knownSig?.signature ?? null)
        : (dbById.get(rootConversationId)?.signature ??
          this.deps.statDbSignature(join(this.conversationsDir, `${rootConversationId}.db`))?.signature ??
          null);

    const analysis = loaded?.analysis ?? null;
    const fallbackActivityMs = loaded?.lastActivityMs ?? chosen.mtimeMs;
    const metrics = analysis
      ? computeLiveSessionMetrics({
          analysis,
          contextLimit: loaded!.contextLimit,
          lastActivityMs: fallbackActivityMs,
          nowMs,
        })
      : null;

    return {
      session: analysis,
      workspaceRoot: resolveWorkspaceRoot(
        chosen.workspaces,
        req.workspaceUris ?? [],
        loaded?.toolTargets ?? [],
      ),
      contextLimit: metrics?.contextLimit ?? DEFAULT_CONTEXT_LIMIT,
      currentContextTokens: metrics?.currentContextTokens ?? 0,
      zone: metrics?.zone ?? "SAUDAVEL",
      lastActivityMs: metrics?.lastActivityMs ?? fallbackActivityMs,
      ttlRemainingMs: metrics?.ttlRemainingMs ?? computeTtlRemainingMs(fallbackActivityMs, nowMs),
      workspaceMatched,
      primaryModel: analysis && analysis.turnCount > 0 ? analysis.primaryModel : null,
      parentConversationId,
      agentName,
      taskTitle,
      rootConversationId,
      rootSubagentCount,
      rootSignature,
      recentSessions,
      activeSessions,
      updatedAtMs: nowMs,
    };
  }

  getTtlCurve(req: TtlCurveRequest = {}, nowMs = Date.now()): SidecarTtlCurveResponse {
    const forceRefresh = Boolean(req.forceRefresh);
    const hints = this.getHints(forceRefresh);
    const allDbs = this.deps.listAllConversations(this.conversationsDir);
    const presentIds = new Set(allDbs.map((d) => d.conversationId));

    for (const cachedId of Array.from(this.sessionCache.keys())) {
      if (!presentIds.has(cachedId)) this.sessionCache.delete(cachedId);
    }

    let skippedErrors = 0;
    const validEntries: TtlCurveSessionInput[] = [];

    for (const entry of allDbs) {
      try {
        const loaded = this.loadOrReuseSession(
          entry.conversationId,
          hints,
          { signature: entry.signature, fileMtimeMs: entry.mtimeMs },
          forceRefresh,
        );
        if (!loaded || loaded.loadError) {
          skippedErrors += 1;
          continue;
        }
        if (loaded.analysis && loaded.analysis.turnCount > 0) {
          validEntries.push({
            analysis: loaded.analysis,
            workspaceRoot: loaded.workspaceRoot,
            hintWorkspaces: hints.get(entry.conversationId)?.workspaces ?? [],
          });
        }
      } catch {
        skippedErrors += 1;
      }
    }

    const { models, workspaces } = collectTtlCurveFilterOptions(validEntries);
    const { workspaceLabel, analyses } = filterTtlCurveSessions(validEntries, req.workspaceFilter);
    const rawModel = req.modelFilter?.trim() ?? "";
    const effectiveModelFilter =
      rawModel.length > 0 && rawModel.toLowerCase() !== "all" ? rawModel : undefined;

    const report = analyzeTtlCurve(analyses, {
      workspaceFilter: workspaceLabel,
      modelFilter: effectiveModelFilter,
    });

    return { report, models, workspaces, skippedErrors, computedAtMs: nowMs };
  }
}
