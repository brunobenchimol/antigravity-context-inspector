import type { SessionAnalysis, TurnAnalysis } from "./analyzer.ts";

export type TtlBucketId =
  | "0-2m"
  | "2-5m"
  | "5-8m"
  | "8-12m"
  | "12-20m"
  | "20-60m"
  | ">60m";

export type RetentionClass = "HIT" | "PARTIAL" | "MISS";

export interface TtlBucketDefinition {
  id: TtlBucketId;
  rangeLabel: string;
  minSec: number;
  maxSec: number | null;
}

export const TTL_BUCKETS: readonly TtlBucketDefinition[] = [
  { id: "0-2m", rangeLabel: "<120s", minSec: 0, maxSec: 120 },
  { id: "2-5m", rangeLabel: "120-299s", minSec: 120, maxSec: 300 },
  { id: "5-8m", rangeLabel: "300-479s", minSec: 300, maxSec: 480 },
  { id: "8-12m", rangeLabel: "480-719s", minSec: 480, maxSec: 720 },
  { id: "12-20m", rangeLabel: "720-1199s", minSec: 720, maxSec: 1200 },
  { id: "20-60m", rangeLabel: "1200-3599s", minSec: 1200, maxSec: 3600 },
  { id: ">60m", rangeLabel: ">=3600s", minSec: 3600, maxSec: null },
];

export const DEFAULT_MIN_PREV_TOKENS = 10_000;
export const DEFAULT_LOW_SAMPLE_THRESHOLD = 15;
export const LONG_CONTEXT_STRATUM_THRESHOLD = 200_000;
export const MIN_CONTINUITY_RATIO = 0.75;
export const HIT_RETENTION_THRESHOLD = 0.70;
export const PARTIAL_RETENTION_THRESHOLD = 0.10;

export interface TtlCurveOptions {
  workspaceFilter?: string;
  modelFilter?: string;
  minPrevTokens?: number;
  lowSampleThreshold?: number;
}

export interface TtlBucketStats {
  bucket: TtlBucketId;
  rangeLabel: string;
  transitions: number;
  uniqueSessions: number;
  hits: number;
  partials: number;
  misses: number;
  hitRate: number;
  medianRetention: number;
  lowSample: boolean;
}

export interface TtlCurveStratum {
  id: "under200k" | "atOrAbove200k";
  label: string;
  totalTransitions: number;
  uniqueSessions: number;
  buckets: TtlBucketStats[];
}

export interface TtlCurveExcludedCounts {
  modelSwitch: number;
  modelFilterMismatch: number;
  belowMinPrevTokens: number;
  compactionOrTruncation: number;
  invalidGap: number;
}

export interface TtlCurveReport {
  workspaceFilter: string;
  modelFilter: string;
  minPrevTokens: number;
  lowSampleThreshold: number;
  scannedSessions: number;
  sessionsWithTransitions: number;
  totalTransitions: number;
  excludedCounts: TtlCurveExcludedCounts;
  under200k: TtlCurveStratum;
  atOrAbove200k: TtlCurveStratum;
}

interface BucketAccumulator {
  def: TtlBucketDefinition;
  sessions: Set<string>;
  retentions: number[];
  hits: number;
  partials: number;
  misses: number;
}

interface StratumAccumulator {
  id: "under200k" | "atOrAbove200k";
  label: string;
  sessions: Set<string>;
  buckets: Map<TtlBucketId, BucketAccumulator>;
}

/** Computes the median of a numeric array (0 for empty arrays). */
export function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Maps a non-negative idle gap in seconds to its TTL bucket identifier. */
export function findTtlBucketId(gapSec: number): TtlBucketId {
  for (const b of TTL_BUCKETS) {
    if (gapSec >= b.minSec && (b.maxSec === null || gapSec < b.maxSec)) {
      return b.id;
    }
  }
  return ">60m";
}

/** Classifies prefix cache retention relative to the previous turn's total input tokens. */
export function classifyRetention(retention: number): RetentionClass {
  if (retention >= HIT_RETENTION_THRESHOLD) return "HIT";
  if (retention >= PARTIAL_RETENTION_THRESHOLD) return "PARTIAL";
  return "MISS";
}

function createStratumAccumulator(
  id: "under200k" | "atOrAbove200k",
  label: string,
): StratumAccumulator {
  const buckets = new Map<TtlBucketId, BucketAccumulator>();
  for (const def of TTL_BUCKETS) {
    buckets.set(def.id, {
      def,
      sessions: new Set<string>(),
      retentions: [],
      hits: 0,
      partials: 0,
      misses: 0,
    });
  }
  return { id, label, sessions: new Set<string>(), buckets };
}

function finalizeStratum(acc: StratumAccumulator, lowSampleThreshold: number): TtlCurveStratum {
  let totalTransitions = 0;
  const buckets: TtlBucketStats[] = TTL_BUCKETS.map((def) => {
    const b = acc.buckets.get(def.id)!;
    const transitions = b.retentions.length;
    totalTransitions += transitions;
    return {
      bucket: def.id,
      rangeLabel: def.rangeLabel,
      transitions,
      uniqueSessions: b.sessions.size,
      hits: b.hits,
      partials: b.partials,
      misses: b.misses,
      hitRate: transitions > 0 ? b.hits / transitions : 0,
      medianRetention: computeMedian(b.retentions),
      lowSample: transitions < lowSampleThreshold,
    };
  });

  return {
    id: acc.id,
    label: acc.label,
    totalTransitions,
    uniqueSessions: acc.sessions.size,
    buckets,
  };
}

function getValidGapSec(curr: TurnAnalysis): number | null {
  if (curr.gapFromPrevMs === null) return null;
  const gapSec = curr.gapFromPrevMs / 1000;
  if (!Number.isFinite(gapSec) || gapSec < 0) return null;
  return gapSec;
}

/**
 * Analyzes empirical Prompt Cache survival curves across consecutive clean turn transitions,
 * stratified by prior context size (<200k vs >=200k) and idle pause buckets.
 */
export function analyzeTtlCurve(
  sessions: SessionAnalysis[],
  options: TtlCurveOptions = {},
): TtlCurveReport {
  const minPrevTokens = options.minPrevTokens ?? DEFAULT_MIN_PREV_TOKENS;
  const lowSampleThreshold = options.lowSampleThreshold ?? DEFAULT_LOW_SAMPLE_THRESHOLD;
  const rawModelFilter = options.modelFilter?.trim() ?? "";
  const modelNeedle = rawModelFilter.toLowerCase();
  const workspaceFilter = options.workspaceFilter?.trim() || "ALL";

  const under200k = createStratumAccumulator("under200k", "Contexto < 200k");
  const atOrAbove200k = createStratumAccumulator("atOrAbove200k", "Contexto >= 200k");
  const sessionsWithTransitions = new Set<string>();

  const excludedCounts: TtlCurveExcludedCounts = {
    modelSwitch: 0,
    modelFilterMismatch: 0,
    belowMinPrevTokens: 0,
    compactionOrTruncation: 0,
    invalidGap: 0,
  };

  let totalTransitions = 0;

  for (const session of sessions) {
    for (let t = 1; t < session.turns.length; t++) {
      const prev = session.turns[t - 1]!;
      const curr = session.turns[t]!;

      if (curr.event === "MODEL_SWITCH" || prev.modelLabel !== curr.modelLabel) {
        excludedCounts.modelSwitch += 1;
        continue;
      }

      if (modelNeedle && !curr.modelLabel.toLowerCase().includes(modelNeedle)) {
        excludedCounts.modelFilterMismatch += 1;
        continue;
      }

      if (
        !Number.isFinite(prev.totalInputTokens) ||
        prev.totalInputTokens <= 0 ||
        prev.totalInputTokens < minPrevTokens
      ) {
        excludedCounts.belowMinPrevTokens += 1;
        continue;
      }

      if (
        curr.event === "COMPACTION" ||
        !Number.isFinite(curr.totalInputTokens) ||
        curr.totalInputTokens < prev.totalInputTokens * MIN_CONTINUITY_RATIO
      ) {
        excludedCounts.compactionOrTruncation += 1;
        continue;
      }

      const gapSec = getValidGapSec(curr);
      if (gapSec === null) {
        excludedCounts.invalidGap += 1;
        continue;
      }

      const safeCacheRead = Number.isFinite(curr.cacheReadTokens) ? Math.max(0, curr.cacheReadTokens) : 0;
      const retention = Math.min(1, safeCacheRead / prev.totalInputTokens);
      const retentionClass = classifyRetention(retention);
      const bucketId = findTtlBucketId(gapSec);

      const targetStratum =
        prev.totalInputTokens < LONG_CONTEXT_STRATUM_THRESHOLD ? under200k : atOrAbove200k;
      const bucketAcc = targetStratum.buckets.get(bucketId)!;

      targetStratum.sessions.add(session.conversationId);
      bucketAcc.sessions.add(session.conversationId);
      bucketAcc.retentions.push(retention);
      if (retentionClass === "HIT") bucketAcc.hits += 1;
      else if (retentionClass === "PARTIAL") bucketAcc.partials += 1;
      else bucketAcc.misses += 1;

      sessionsWithTransitions.add(session.conversationId);
      totalTransitions += 1;
    }
  }

  return {
    workspaceFilter,
    modelFilter: rawModelFilter || "ALL",
    minPrevTokens,
    lowSampleThreshold,
    scannedSessions: sessions.length,
    sessionsWithTransitions: sessionsWithTransitions.size,
    totalTransitions,
    excludedCounts,
    under200k: finalizeStratum(under200k, lowSampleThreshold),
    atOrAbove200k: finalizeStratum(atOrAbove200k, lowSampleThreshold),
  };
}
