import type { SessionSummary } from "../storage/driver.ts";
import type { SessionAnalysis } from "./analyzer.ts";
import type { ContextBreakdown } from "./context-breakdown.ts";
import type { InlineScriptsReport } from "./inline-scripts.ts";
import type { MineReport, MineSessionInput } from "./mine.ts";
import type {
  HygieneAlertCode,
  HygieneAlertSeverity,
  SessionHygieneReport,
} from "./session-hygiene.ts";
import type { SubagentTreeReport } from "./subagent-tree.ts";

export const BUNDLE_SCHEMA_VERSION = 1;
export const OVERVIEW_FILE_NAME = "00-overview.md";
export const BUNDLE_JSON_FILE_NAME = "bundle.json";

export interface BundleFileEntry {
  name: string;
  bytes: number;
}

export interface BundleMeta {
  schemaVersion: 1;
  inspectorVersion: string;
  generatedAt: string;
  rootSessionId: string;
  rootShortId: string;
  requestedSessionId: string;
  climbedToParent: boolean;
  totalSessions: number;
  compact: boolean;
  files: BundleFileEntry[];
}

export interface BundleHygieneMatrixRow {
  role: "parent" | "subagent";
  depth: number;
  conversationId: string;
  shortId: string;
  displayLabel: string;
  fileName: string;
  primaryModel: string | null;
  models: string[];
  turns: number;
  t0Fresh: number;
  peakContextTokens: number;
  currentContextTokens: number;
  step0Subagent: boolean;
  step0Probe: boolean;
  inlineScriptPct: number;
  paginatedReadsCount: number;
  paginatedReadsTokens: number;
  paginatedShareOfContext: number;
  duplicateReadsCount: number;
  duplicateReadsTokens: number;
  duplicateSharePct: number;
  cacheBustCount: number;
  ttlCacheBustCount: number;
  errorCount: number;
  warnCount: number;
  highCount: number;
  badges: Array<{ code: HygieneAlertCode; severity: HygieneAlertSeverity }>;
}

export interface BundleOverviewKpis {
  parentCount: number;
  subagentCount: number;
  zeroTurnCount: number;
  totalTurns: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
  wallClockMs: number | null;
  sumDurationMs: number;
  parallelismRatio: number | null;
  parentPeakContextTokens: number;
  maxChildPeakContextTokens: number;
  totalFreshInput: number;
  totalCacheRead: number;
  totalOutput: number;
  totalThinking: number;
  totalReply: number;
  cacheHitRatio: number;
  mcpCalls: number;
  writeCalls: number;
  shellCalls: number;
  errorCount: number;
}

export interface BundleOverview {
  kpis: BundleOverviewKpis;
  subagentTree: SubagentTreeReport;
  hygieneMatrix: BundleHygieneMatrixRow[];
}

export interface BundleSessionEntry {
  role: "parent" | "subagent";
  depth: number;
  parentId: string | null;
  fileName: string;
  displayLabel: string;
  taskTitle: string | null;
  agentName: string | null;
  startedAtMs: number | null;
  endedAtMs: number | null;
  durationMs: number | null;
  errorCount: number;
  summary: SessionSummary;
  analysis: SessionAnalysis;
  contextBreakdown: ContextBreakdown;
  sessionHygiene: SessionHygieneReport;
  inlineScripts: InlineScriptsReport;
}

export interface BundleDocument {
  meta: BundleMeta;
  overview: BundleOverview;
  mine: MineReport;
  sessions: BundleSessionEntry[];
}

export interface BuildBundleDocumentParams {
  requestedSessionId: string;
  rootSessionId: string;
  climbedToParent: boolean;
  inspectorVersion: string;
  generatedAt?: string;
  compact?: boolean;
  parentInput: MineSessionInput;
  descendantInputs: readonly MineSessionInput[];
  depthById?: ReadonlyMap<string, number>;
  parentById?: ReadonlyMap<string, string | null>;
  baselineT0Override?: number;
  domainPath?: string;
}
