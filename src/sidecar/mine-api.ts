import { join } from "node:path";
import { buildWorkspaceDescriptor } from "../core/mine-normalize.ts";
import { minePatterns, type MineReport, type MineSessionInput } from "../core/mine.ts";
import {
  listAllConversationsNode,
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
import { decodeSessionWithBreakdown } from "./breakdown.ts";
import { cleanDisplayPath, findHintByIdOrPrefix } from "./state.ts";

export const MAX_MINE_CACHE_ENTRIES = 8;
export const DEFAULT_MINE_DAYS = 5;
export const ALLOWED_MINE_DAYS = new Set([3, 5, 7, 14, 30]);

export type MineApiScope = "days" | "current";

export interface MineApiRequest {
  scope?: MineApiScope;
  days?: number;
  sessionId?: string;
  workspace?: string;
  withSubagents?: boolean;
  forceRefresh?: boolean;
}

export interface MineApiKpis {
  inlineSharePct: number;
  totalCommands: number;
  totalInlineCalls: number;
  totalDuplicateReads: number;
  totalDuplicateTokens: number;
  idleFreshEst: number;
  idleCacheEst: number;
}

export interface SidecarMineResponse {
  report: MineReport | null;
  scope: MineApiScope;
  days: number;
  sessionId: string;
  sessionTitle: string;
  workspace: string;
  withSubagents: boolean;
  workspaces: string[];
  kpis: MineApiKpis;
  elapsedMs: number;
  cached: boolean;
  generatedAt: string;
  error?: string;
}

export interface MineApiCacheStats { runs: number; cacheHits: number; sessionParses: number; }

export interface MineApiDeps {
  statDbSignature: (dbPath: string) => DbFileSignature | null;
  listAllConversations: (dir: string) => RecentDbEntry[];
  loadConversationLive: (
    dir: string,
    conversationId: string,
    snapDir?: string,
    options?: LoadConversationLiveOptions,
  ) => LiveConversationRaw | null;
  loadSummaryHints: (summariesDbPath: string, snapDir?: string) => Map<string, SummaryHint>;
  loadChildSessionSummaries: (summariesDbPathOrDataDir: string, parentId: string, snapDir?: string) => SessionSummary[];
}

interface CachedMineEntry { filterKey: string; walSignature: string; response: SidecarMineResponse; }
interface CachedDecodedSession { signature: string; input: MineSessionInput | null; }

const EMPTY_KPIS: MineApiKpis = {
  inlineSharePct: 0, totalCommands: 0, totalInlineCalls: 0,
  totalDuplicateReads: 0, totalDuplicateTokens: 0, idleFreshEst: 0, idleCacheEst: 0,
};

function normalizeDays(raw?: number): number {
  return typeof raw === "number" && Number.isInteger(raw) && ALLOWED_MINE_DAYS.has(raw)
    ? raw
    : DEFAULT_MINE_DAYS;
}

function normalizeWorkspace(raw?: string): string {
  const trimmed = raw?.trim() ?? "";
  return !trimmed || trimmed.toLowerCase() === "all" ? "" : trimmed;
}

function isRedundantSessionLabel(label: string, conversationId: string): boolean {
  const norm = label.trim().toLowerCase();
  if (!norm) return true;
  const normId = conversationId.trim().toLowerCase();
  return norm === normId || (normId.length > 0 && norm === normId.slice(0, 8));
}

export function formatMineSessionTitle(
  conversationId: string,
  title: string | null | undefined,
  agentLabel?: string | null,
): string {
  const cleanTitle = (title ?? "").trim();
  if (!isRedundantSessionLabel(cleanTitle, conversationId)) return cleanTitle;
  const cleanAgent = (agentLabel ?? "").trim().replace(/^\[+|\]+$/g, "").trim();
  return !isRedundantSessionLabel(cleanAgent, conversationId) ? `[${cleanAgent}]` : "";
}

function toSessionSummary(conversationId: string, mtimeMs: number, hint: SummaryHint | null | undefined): SessionSummary {
  const isoFallback = mtimeMs > 0 ? new Date(mtimeMs).toISOString() : "";
  if (!hint) {
    return { conversationId, title: conversationId.slice(0, 8), stepCount: 0, lastModifiedTime: isoFallback, workspaceUris: [], parentConversationId: "" };
  }
  return {
    conversationId: hint.conversationId,
    title: hint.title || hint.conversationId.slice(0, 8),
    stepCount: hint.stepCount ?? 0,
    lastModifiedTime: hint.lastModifiedTime || isoFallback,
    workspaceUris: hint.workspaces,
    parentConversationId: hint.parentConversationId ?? "",
    ...(hint.agentName ? { agentName: hint.agentName } : {}),
  };
}

function matchesWorkspaceHint(workspaceUris: string[], workspaceFilter: string): boolean {
  const needle = workspaceFilter.trim().toLowerCase();
  if (!needle || needle === "all") return true;
  if (needle === "no_workspace") return workspaceUris.length === 0;
  const desc = buildWorkspaceDescriptor(workspaceUris);
  return desc.key.includes(needle) || desc.baseLabel.toLowerCase().includes(needle) || workspaceUris.some((u) => u.toLowerCase().includes(needle));
}

function collectWindowWorkspaces(summaries: readonly SessionSummary[]): string[] {
  const map = new Map<string, string>();
  let hasNoWorkspace = false;
  for (const s of summaries) {
    const first = s.workspaceUris.find((u) => u.trim().length > 0);
    if (!first) { hasNoWorkspace = true; continue; }
    const cleaned = cleanDisplayPath(first);
    const key = cleaned.toLowerCase();
    if (key && !map.has(key)) map.set(key, cleaned);
  }
  const sorted = [...map.values()].sort((a, b) => a.localeCompare(b));
  if (hasNoWorkspace) sorted.push("NO_WORKSPACE");
  return sorted;
}

function decodeMineSessionInput(summary: SessionSummary, raw: LiveConversationRaw): MineSessionInput {
  const parsedTs = summary.lastModifiedTime ? Date.parse(summary.lastModifiedTime) : NaN;
  const { analysis, toolSteps, breakdown, subagentType } = decodeSessionWithBreakdown(
    summary.conversationId, raw, Number.isFinite(parsedTs) ? parsedTs : raw.fileMtimeMs, summary.title,
  );
  return {
    summary, analysis, toolSteps, contextBreakdown: breakdown,
    startedAtMs: raw.stepWindowStats?.startedAtMs ?? null,
    endedAtMs: raw.stepWindowStats?.endedAtMs ?? null,
    stepErrorCount: raw.stepWindowStats?.stepErrorCount ?? 0,
    subagentType: subagentType ?? summary.agentName ?? null,
  };
}

function computeKpis(report: MineReport, inputs: readonly MineSessionInput[]): MineApiKpis {
  const validIds = new Set(report.header.filteredSessions.map((s) => s.conversationId));
  let totalCommands = 0;
  for (const item of inputs) {
    if (!validIds.has(item.summary.conversationId)) continue;
    for (const step of item.toolSteps) if (step.toolName === "run_command") totalCommands += 1;
  }
  const totalInlineCalls = report.inlineScripts?.totalInlineCalls ?? 0;
  const inlineSharePct = totalCommands > 0 ? Math.round((totalInlineCalls / totalCommands) * 1000) / 10 : 0;
  let totalDuplicateReads = 0, totalDuplicateTokens = 0, idleFreshEst = 0, idleCacheEst = 0;
  for (const row of report.sessionScores) {
    totalDuplicateReads += row.duplicateReadsCount;
    totalDuplicateTokens += row.duplicateReadsTokens;
  }
  for (const row of report.idleTaxMatrix) {
    idleFreshEst += row.idleFreshEst;
    idleCacheEst += row.idleCacheEst;
  }
  return { inlineSharePct, totalCommands, totalInlineCalls, totalDuplicateReads, totalDuplicateTokens, idleFreshEst, idleCacheEst };
}

export function buildErrorMineResponse(
  req: { scope: MineApiScope; days: number; sessionId: string; workspace: string; withSubagents: boolean },
  error: string,
  nowMs: number,
  workspaces: string[] = [],
): SidecarMineResponse {
  return { report: null, ...req, sessionTitle: "", workspaces, kpis: { ...EMPTY_KPIS }, elapsedMs: 0, cached: false, generatedAt: new Date(nowMs).toISOString(), error };
}

/**
 * On-demand read-only Mine API service with bounded 8-entry LRU cache
 * keyed by `(scope|days|sessionId|workspace|withSubagents)` + current WAL signature.
 */
export class MineApiService {
  private readonly deps: MineApiDeps;
  private readonly reportCache = new Map<string, CachedMineEntry>();
  private readonly sessionCache = new Map<string, CachedDecodedSession>();
  private cachedSummaries: { signature: string; hints: Map<string, SummaryHint> } | null = null;
  private readonly stats: MineApiCacheStats = { runs: 0, cacheHits: 0, sessionParses: 0 };

  constructor(
    private readonly conversationsDir: string,
    private readonly summariesDbPath: string,
    private readonly snapDir?: string,
    deps?: Partial<MineApiDeps>,
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignatureNode,
      listAllConversations: deps?.listAllConversations ?? listAllConversationsNode,
      loadConversationLive: deps?.loadConversationLive ?? loadConversationLiveNode,
      loadSummaryHints: deps?.loadSummaryHints ?? loadSummaryHintsNode,
      loadChildSessionSummaries: deps?.loadChildSessionSummaries ?? loadChildSessionSummariesNode,
    };
  }

  getStats(): MineApiCacheStats { return { ...this.stats }; }
  getCacheSize(): number { return this.reportCache.size; }

  private finalizeResponse(
    filterKey: string,
    walSignature: string,
    meta: { scope: MineApiScope; days: number; sessionId: string; sessionTitle: string; workspace: string; withSubagents: boolean; workspaces: string[] },
    report: MineReport,
    inputs: readonly MineSessionInput[],
    elapsedMs: number,
    nowMs: number,
  ): SidecarMineResponse {
    const response: SidecarMineResponse = {
      report, ...meta, kpis: computeKpis(report, inputs),
      elapsedMs, cached: false, generatedAt: new Date(nowMs).toISOString(),
    };
    this.putCachedReport(filterKey, walSignature, response);
    return response;
  }

  private getHints(forceRefresh: boolean): { signature: string; hints: Map<string, SummaryHint> } {
    const sig = this.deps.statDbSignature(this.summariesDbPath);
    if (!sig) {
      this.cachedSummaries = null;
      return { signature: "nosum", hints: new Map() };
    }
    if (!forceRefresh && this.cachedSummaries?.signature === sig.signature) {
      return this.cachedSummaries;
    }
    const hints = this.deps.loadSummaryHints(this.summariesDbPath, this.snapDir);
    this.cachedSummaries = { signature: sig.signature, hints };
    return this.cachedSummaries;
  }

  private getCachedReport(filterKey: string, walSignature: string): SidecarMineResponse | null {
    const key = `${filterKey}\0${walSignature}`;
    const cached = this.reportCache.get(key);
    if (!cached) return null;
    this.reportCache.delete(key);
    this.reportCache.set(key, cached);
    this.stats.cacheHits += 1;
    return { ...cached.response, cached: true };
  }

  private putCachedReport(filterKey: string, walSignature: string, response: SidecarMineResponse): void {
    for (const [k, entry] of this.reportCache.entries()) {
      if (entry.filterKey === filterKey) this.reportCache.delete(k);
    }
    while (this.reportCache.size >= MAX_MINE_CACHE_ENTRIES) {
      const oldest = this.reportCache.keys().next().value;
      if (oldest === undefined) break;
      this.reportCache.delete(oldest);
    }
    this.reportCache.set(`${filterKey}\0${walSignature}`, { filterKey, walSignature, response });
  }

  private loadDecodedSession(
    summary: SessionSummary,
    knownSig: string,
    forceRefresh: boolean,
  ): { input: MineSessionInput | null; empty: boolean; error: boolean } {
    const cached = this.sessionCache.get(summary.conversationId);
    if (!forceRefresh && cached?.signature === knownSig) {
      return cached.input
        ? { input: { ...cached.input, summary }, empty: false, error: false }
        : { input: null, empty: true, error: false };
    }
    this.stats.sessionParses += 1;
    try {
      const raw = this.deps.loadConversationLive(
        this.conversationsDir,
        summary.conversationId,
        this.snapDir,
        { includeLastGenBlob: true },
      );
      if (!raw) return { input: null, empty: false, error: true };
      const effectiveSig = raw.signature || knownSig;
      const input = decodeMineSessionInput(summary, raw);
      if (raw.genRows.length === 0) {
        this.sessionCache.set(summary.conversationId, { signature: effectiveSig, input: null });
        return { input, empty: true, error: false };
      }
      this.sessionCache.set(summary.conversationId, { signature: effectiveSig, input });
      return { input, empty: false, error: false };
    } catch {
      return { input: null, empty: false, error: true };
    }
  }

  private resolveCurrentSessionId(
    rawQuery: string,
    hints: Map<string, SummaryHint>,
  ): { id: string; sig: DbFileSignature } | null {
    const hint = findHintByIdOrPrefix(hints, rawQuery);
    if (hint) {
      const sig = this.deps.statDbSignature(join(this.conversationsDir, `${hint.conversationId}.db`));
      if (sig) return { id: hint.conversationId, sig };
    }
    const directSig = this.deps.statDbSignature(join(this.conversationsDir, `${rawQuery}.db`));
    if (directSig) return { id: rawQuery, sig: directSig };
    const qLower = rawQuery.toLowerCase();
    const match = this.deps
      .listAllConversations(this.conversationsDir)
      .find((d) => d.conversationId.toLowerCase().startsWith(qLower));
    return match
      ? { id: match.conversationId, sig: { signature: match.signature, fileMtimeMs: match.mtimeMs } }
      : null;
  }

  private runCurrentScope(
    rawSessionId: string,
    days: number,
    withSubagents: boolean,
    forceRefresh: boolean,
    nowMs: number,
  ): SidecarMineResponse {
    const reqMeta = { scope: "current" as const, days, sessionId: rawSessionId, workspace: "", withSubagents };
    if (!rawSessionId) {
      return buildErrorMineResponse(reqMeta, "sessionId is required when scope is 'current'", nowMs);
    }

    const { signature: sumSig, hints } = this.getHints(forceRefresh);
    const resolved = this.resolveCurrentSessionId(rawSessionId, hints);
    if (!resolved) return buildErrorMineResponse(reqMeta, "Conversation database not found", nowMs);

    const rootSummary = toSessionSummary(resolved.id, resolved.sig.fileMtimeMs, hints.get(resolved.id));
    const childrenMap = new Map<string, { summary: SessionSummary; sig: DbFileSignature }>();
    if (withSubagents) {
      const childList = [...this.deps.loadChildSessionSummaries(this.summariesDbPath, resolved.id, this.snapDir)];
      for (const h of hints.values()) {
        if (h.parentConversationId === resolved.id && !childList.some((c) => c.conversationId === h.conversationId)) {
          childList.push(toSessionSummary(h.conversationId, 0, h));
        }
      }
      for (const child of childList) {
        const cSig = this.deps.statDbSignature(join(this.conversationsDir, `${child.conversationId}.db`));
        if (cSig) childrenMap.set(child.conversationId, { summary: child, sig: cSig });
      }
    }

    const childSigParts = [...childrenMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, item]) => `${id}:${item.sig.signature}`);
    const walSignature = `${sumSig}|${resolved.id}:${resolved.sig.signature}|${childSigParts.join(",")}`;
    const filterKey = `current|${days}|${resolved.id}||${withSubagents}`;

    if (!forceRefresh) {
      const hit = this.getCachedReport(filterKey, walSignature);
      if (hit) return hit;
    }

    const t0 = Date.now();
    this.stats.runs += 1;
    let skippedEmpty = 0;
    let skippedErrors = 0;
    const inputs: MineSessionInput[] = [];

    const rootLoaded = this.loadDecodedSession(rootSummary, resolved.sig.signature, forceRefresh);
    if (rootLoaded.error) {
      return buildErrorMineResponse({ ...reqMeta, sessionId: resolved.id }, "Failed to read conversation snapshot", nowMs);
    }
    if (rootLoaded.input && rootLoaded.input.analysis.turnCount >= 1) inputs.push(rootLoaded.input);
    else skippedEmpty += 1;

    for (const child of childrenMap.values()) {
      const loaded = this.loadDecodedSession(child.summary, child.sig.signature, forceRefresh);
      if (loaded.error) skippedErrors += 1;
      else if (loaded.input) inputs.push(loaded.input);
      else skippedEmpty += 1;
    }

    const elapsedMs = Math.max(0, Date.now() - t0);
    const report = minePatterns(inputs, {
      sessionIds: [resolved.id],
      minTurns: 1,
      withSubagents,
      includeSubagents: withSubagents,
      expandInlineScripts: true,
      nowMs,
      externalCounts: { skippedEmpty, skippedErrors },
      elapsedMs,
    });

    const sessionTitle = formatMineSessionTitle(
      resolved.id,
      rootSummary.title,
      rootSummary.agentName || rootLoaded.input?.subagentType,
    );
    return this.finalizeResponse(
      filterKey, walSignature,
      { scope: "current", days, sessionId: resolved.id, sessionTitle, workspace: "", withSubagents, workspaces: collectWindowWorkspaces([rootSummary]) },
      report, inputs, elapsedMs, nowMs,
    );
  }

  private runDaysScope(
    days: number,
    workspace: string,
    withSubagents: boolean,
    forceRefresh: boolean,
    nowMs: number,
  ): SidecarMineResponse {
    const { signature: sumSig, hints } = this.getHints(forceRefresh);
    const allDbs = this.deps.listAllConversations(this.conversationsDir);
    const cutoffMs = nowMs - days * 86_400_000;

    let subagentsIgnored = 0;
    const windowEntries: Array<{ entry: RecentDbEntry; summary: SessionSummary }> = [];
    for (const entry of allDbs) {
      const summary = toSessionSummary(entry.conversationId, entry.mtimeMs, hints.get(entry.conversationId));
      const parsedTs = summary.lastModifiedTime ? Date.parse(summary.lastModifiedTime) : NaN;
      if ((Number.isFinite(parsedTs) ? parsedTs : entry.mtimeMs) < cutoffMs) continue;
      if (!withSubagents && summary.parentConversationId) {
        subagentsIgnored += 1;
        continue;
      }
      windowEntries.push({ entry, summary });
    }

    const workspaces = collectWindowWorkspaces(windowEntries.map((w) => w.summary));
    const filteredEntries = workspace
      ? windowEntries.filter((w) => matchesWorkspaceHint(w.summary.workspaceUris, workspace))
      : windowEntries;
    const sigParts = [...filteredEntries]
      .sort((a, b) => a.entry.conversationId.localeCompare(b.entry.conversationId))
      .map((w) => `${w.entry.conversationId}:${w.entry.signature}`);
    const walSignature = `${sumSig}|${sigParts.join(",")}`;
    const filterKey = `days|${days}||${workspace}|${withSubagents}`;

    if (!forceRefresh) {
      const hit = this.getCachedReport(filterKey, walSignature);
      if (hit) return hit;
    }

    const t0 = Date.now();
    this.stats.runs += 1;
    let skippedEmpty = 0;
    let skippedErrors = 0;
    const inputs: MineSessionInput[] = [];
    for (const item of filteredEntries) {
      const loaded = this.loadDecodedSession(item.summary, item.entry.signature, forceRefresh);
      if (loaded.error) skippedErrors += 1;
      else if (loaded.empty || !loaded.input) skippedEmpty += 1;
      else inputs.push(loaded.input);
    }

    const elapsedMs = Math.max(0, Date.now() - t0);
    const report = minePatterns(inputs, {
      days,
      minTurns: 5,
      workspaceFilter: workspace || "all",
      withSubagents,
      includeSubagents: withSubagents,
      expandInlineScripts: true,
      nowMs,
      externalCounts: { subagentsIgnored, skippedEmpty, skippedErrors },
      elapsedMs,
    });

    return this.finalizeResponse(
      filterKey, walSignature,
      { scope: "days", days, sessionId: "", sessionTitle: "", workspace, withSubagents, workspaces },
      report, inputs, elapsedMs, nowMs,
    );
  }

  getMineReport(req: MineApiRequest = {}, nowMs = Date.now()): SidecarMineResponse {
    const scope: MineApiScope = req.scope === "current" ? "current" : "days";
    const days = normalizeDays(req.days);
    const workspace = scope === "days" ? normalizeWorkspace(req.workspace) : "";
    const withSubagents = Boolean(req.withSubagents);
    const forceRefresh = Boolean(req.forceRefresh);
    if (scope === "current") {
      return this.runCurrentScope(req.sessionId?.trim() ?? "", days, withSubagents, forceRefresh, nowMs);
    }
    return this.runDaysScope(days, workspace, withSubagents, forceRefresh, nowMs);
  }
}
