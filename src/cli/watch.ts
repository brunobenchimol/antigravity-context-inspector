import { join } from "node:path";
import { analyzeSession, type SessionAnalysis } from "../core/analyzer.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import {
  DEFAULT_CONTEXT_LIMIT,
  computeLastActivityMs,
  computeLatestStepTs,
  computeLiveSessionMetrics,
  type LiveSessionMetrics,
} from "../core/live-metrics.ts";
import { parseToolStep } from "../core/steps.ts";
import { extractPlannerStepTimestamps } from "../core/turn-timestamps.ts";
import {
  loadConversationRaw,
  loadSessionSummaries,
  statDbSignature,
  type DbFileSignature,
} from "../storage/bun-sqlite.ts";
import type { RawGenRow, RawStepRow, SessionSummary } from "../storage/driver.ts";
import {
  formatClockTime,
  formatCompactTokens,
  formatIdleDuration,
  formatTtlCountdown,
  formatWatchFrame,
  formatWatchRowCells,
  truncateText,
} from "./watch-formatter.ts";

export {
  formatClockTime,
  formatCompactTokens,
  formatIdleDuration,
  formatTtlCountdown,
  formatWatchFrame,
  formatWatchRowCells,
  truncateText,
};

export const DEFAULT_WATCH_INTERVAL_SEC = 10;
export const MIN_WATCH_INTERVAL_SEC = 2;
export const DEFAULT_WATCH_LIMIT = 5;
export const DEFAULT_MAX_IDLE_MIN = 60;

export interface WatchOptions {
  intervalSec: number;
  limit: number;
  hasExplicitLimit: boolean;
  maxIdleMin: number;
  workspace: string;
  sessions: string[];
  once: boolean;
  dataDir?: string;
  includeSubagents: boolean;
}

export interface WatchRow {
  conversationId: string;
  title: string;
  metrics: LiveSessionMetrics;
}

export interface WatchCacheStats {
  summariesReloads: number;
  sessionParses: number;
  sessionCacheHits: number;
}

export interface WatchDeps {
  statDbSignature: (dbPath: string) => DbFileSignature | null;
  loadSessionSummaries: (summariesDbPath: string) => { sessions: SessionSummary[] };
  loadConversationRaw: (
    conversationsDir: string,
    conversationId: string,
  ) => { genRows: RawGenRow[]; stepRows: RawStepRow[]; fileMtimeMs?: number } | null;
}

interface CachedSummaries {
  signature: string;
  sessions: SessionSummary[];
}

interface CachedSessionEntry {
  signature: string;
  analysis: SessionAnalysis | null;
  contextLimit: number;
  lastActivityMs: number;
}

function readFlagValue(argv: string[], idx: number, flagName: string): { value: string; nextIdx: number } {
  const arg = argv[idx]!;
  const eqPrefix = `${flagName}=`;
  if (arg.startsWith(eqPrefix)) {
    const val = arg.slice(eqPrefix.length);
    if (!val) throw new Error(`${flagName} requires a value.`);
    return { value: val, nextIdx: idx };
  }
  const next = argv[idx + 1];
  if (next === undefined || next.startsWith("-")) {
    throw new Error(`${flagName} requires a value.`);
  }
  return { value: next, nextIdx: idx + 1 };
}

export function parseWatchArgs(argv: string[]): WatchOptions {
  const options: WatchOptions = {
    intervalSec: DEFAULT_WATCH_INTERVAL_SEC,
    limit: DEFAULT_WATCH_LIMIT,
    hasExplicitLimit: false,
    maxIdleMin: DEFAULT_MAX_IDLE_MIN,
    workspace: "",
    sessions: [],
    once: false,
    includeSubagents: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--interval" || arg.startsWith("--interval=")) {
      const { value, nextIdx } = readFlagValue(argv, i, "--interval");
      i = nextIdx;
      const n = Number(value);
      if (!Number.isFinite(n) || n < MIN_WATCH_INTERVAL_SEC) {
        throw new Error(
          `Invalid --interval "${value}": expected a finite number >= ${MIN_WATCH_INTERVAL_SEC} seconds.`,
        );
      }
      options.intervalSec = n;
    } else if (arg === "--limit" || arg.startsWith("--limit=")) {
      const { value, nextIdx } = readFlagValue(argv, i, "--limit");
      i = nextIdx;
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --limit "${value}": expected a positive integer >= 1.`);
      }
      options.limit = n;
      options.hasExplicitLimit = true;
    } else if (arg === "--max-idle" || arg.startsWith("--max-idle=")) {
      const { value, nextIdx } = readFlagValue(argv, i, "--max-idle");
      i = nextIdx;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error(
          `Invalid --max-idle "${value}": expected a finite number >= 0 minutes.`,
        );
      }
      options.maxIdleMin = n;
    } else if (arg === "--workspace" || arg.startsWith("--workspace=")) {
      const { value, nextIdx } = readFlagValue(argv, i, "--workspace");
      i = nextIdx;
      options.workspace = value;
    } else if (arg === "--sessions" || arg.startsWith("--sessions=")) {
      const { value, nextIdx } = readFlagValue(argv, i, "--sessions");
      i = nextIdx;
      const seen = new Set(options.sessions);
      for (const part of value.split(",")) {
        const trimmed = part.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          options.sessions.push(trimmed);
        }
      }
    } else if (arg === "--data-dir" || arg.startsWith("--data-dir=")) {
      const { value, nextIdx } = readFlagValue(argv, i, "--data-dir");
      i = nextIdx;
      options.dataDir = value;
    } else if (arg === "--once") {
      options.once = true;
    } else if (arg === "--include-subagents") {
      options.includeSubagents = true;
    }
  }

  return options;
}

function selectSessions(
  allSessions: SessionSummary[],
  conversationsDir: string,
  options: WatchOptions,
  statFn: WatchDeps["statDbSignature"],
): SessionSummary[] {
  const wsNeedle = options.workspace.trim().toLowerCase();

  if (options.sessions.length > 0) {
    const selected: SessionSummary[] = [];
    const seenIds = new Set<string>();
    for (const query of options.sessions) {
      const match = allSessions.find(
        (s) => s.conversationId === query || s.conversationId.startsWith(query),
      );
      if (match) {
        if (!seenIds.has(match.conversationId)) {
          seenIds.add(match.conversationId);
          selected.push(match);
        }
        continue;
      }
      if (!seenIds.has(query) && statFn(join(conversationsDir, `${query}.db`))) {
        seenIds.add(query);
        selected.push({
          conversationId: query,
          title: "(direct .db)",
          stepCount: 0,
          lastModifiedTime: "",
          workspaceUris: [],
          parentConversationId: "",
        });
      }
    }
    const filtered = wsNeedle
      ? selected.filter((s) => s.workspaceUris.some((u) => u.toLowerCase().includes(wsNeedle)))
      : selected;
    return options.hasExplicitLimit ? filtered.slice(0, options.limit) : filtered;
  }

  const filtered = allSessions.filter((s) => {
    if (!options.includeSubagents && s.parentConversationId) return false;
    if (!wsNeedle) return true;
    return s.workspaceUris.some((u) => u.toLowerCase().includes(wsNeedle));
  });
  return filtered.slice(0, options.limit);
}

export class WatchMonitor {
  private readonly deps: WatchDeps;
  private cachedSummaries: CachedSummaries | null = null;
  private readonly sessionCache = new Map<string, CachedSessionEntry>();
  private stats: WatchCacheStats = {
    summariesReloads: 0,
    sessionParses: 0,
    sessionCacheHits: 0,
  };

  constructor(
    private readonly summariesDbPath: string,
    private readonly conversationsDir: string,
    private readonly options: WatchOptions,
    deps?: Partial<WatchDeps>,
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignature,
      loadSessionSummaries: deps?.loadSessionSummaries ?? loadSessionSummaries,
      loadConversationRaw: deps?.loadConversationRaw ?? loadConversationRaw,
    };
  }

  getStats(): WatchCacheStats {
    return { ...this.stats };
  }

  private getSessions(): SessionSummary[] {
    const sig = this.deps.statDbSignature(this.summariesDbPath);
    if (!sig) {
      this.cachedSummaries = { signature: "", sessions: [] };
      return [];
    }
    if (this.cachedSummaries && this.cachedSummaries.signature === sig.signature) {
      return this.cachedSummaries.sessions;
    }
    const { sessions } = this.deps.loadSessionSummaries(this.summariesDbPath);
    this.stats.summariesReloads += 1;
    this.cachedSummaries = { signature: sig.signature, sessions };
    return sessions;
  }

  private loadOrReuseSession(summary: SessionSummary): CachedSessionEntry | null {
    const dbPath = join(this.conversationsDir, `${summary.conversationId}.db`);
    const sig = this.deps.statDbSignature(dbPath);
    if (!sig) {
      this.sessionCache.delete(summary.conversationId);
      return null;
    }

    const cached = this.sessionCache.get(summary.conversationId);
    if (cached && cached.signature === sig.signature) {
      this.stats.sessionCacheHits += 1;
      return cached;
    }

    const raw = this.deps.loadConversationRaw(this.conversationsDir, summary.conversationId);
    this.stats.sessionParses += 1;

    if (!raw || raw.genRows.length === 0) {
      const toolSteps = raw
        ? raw.stepRows
            .map((r) => parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload))
            .filter((x): x is NonNullable<typeof x> => x !== null)
        : [];
      const latestStepTs = computeLatestStepTs(toolSteps);
      const fileMtimeMs = Math.max(sig.fileMtimeMs, raw?.fileMtimeMs ?? 0);
      const entry: CachedSessionEntry = {
        signature: sig.signature,
        analysis: null,
        contextLimit: DEFAULT_CONTEXT_LIMIT,
        lastActivityMs: computeLastActivityMs(latestStepTs, fileMtimeMs),
      };
      this.sessionCache.set(summary.conversationId, entry);
      return entry;
    }

    const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
    const toolSteps = raw.stepRows
      .map((r) => parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload))
      .filter((x): x is NonNullable<typeof x> => x !== null);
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
    const latestStepTs = computeLatestStepTs(toolSteps);
    const fileMtimeMs = Math.max(sig.fileMtimeMs, raw.fileMtimeMs ?? 0);
    const lastTurnRaw = genTurns[genTurns.length - 1];
    const entry: CachedSessionEntry = {
      signature: sig.signature,
      analysis,
      contextLimit: lastTurnRaw?.contextLimitTokens || DEFAULT_CONTEXT_LIMIT,
      lastActivityMs: computeLastActivityMs(latestStepTs, fileMtimeMs),
    };
    this.sessionCache.set(summary.conversationId, entry);
    return entry;
  }

  poll(nowMs = Date.now()): WatchRow[] {
    const allSessions = this.getSessions();
    const targets = selectSessions(
      allSessions,
      this.conversationsDir,
      this.options,
      this.deps.statDbSignature,
    );

    const maxIdleMs =
      this.options.sessions.length === 0 && this.options.maxIdleMin > 0
        ? this.options.maxIdleMin * 60_000
        : 0;

    const rows: WatchRow[] = [];
    for (const summary of targets) {
      const cached = this.loadOrReuseSession(summary);
      if (!cached) continue;
      const metrics = computeLiveSessionMetrics({
        analysis: cached.analysis,
        contextLimit: cached.contextLimit,
        lastActivityMs: cached.lastActivityMs,
        nowMs,
      });
      if (maxIdleMs > 0 && metrics.idleMs > maxIdleMs) continue;
      rows.push({
        conversationId: summary.conversationId,
        title: summary.title,
        metrics,
      });
    }
    return rows;
  }
}

export async function runWatchCommand(
  summariesDbPath: string,
  conversationsDir: string,
  options: WatchOptions,
): Promise<void> {
  const monitor = new WatchMonitor(summariesDbPath, conversationsDir, options);
  const shouldClearScreen = Boolean(process.stdout.isTTY) && !options.once;

  const renderTick = (): void => {
    const nowMs = Date.now();
    const rows = monitor.poll(nowMs);
    const frame = formatWatchFrame(rows, options, nowMs);
    const prefix = shouldClearScreen ? "\x1b[2J\x1b[H" : "";
    process.stdout.write(`${prefix}${frame}\n`);
  };

  renderTick();
  if (options.once) return;

  await new Promise<void>((resolve) => {
    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      process.off("SIGINT", cleanup);
      process.off("SIGTERM", cleanup);
      if (process.stdout.isTTY) {
        process.stdout.write("\n");
      }
      resolve();
    };

    const timer = setInterval(() => {
      if (!closed) renderTick();
    }, options.intervalSec * 1000);

    process.on("SIGINT", cleanup);
    process.on("SIGTERM", cleanup);
  });
}
