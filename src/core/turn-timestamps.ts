import { decodeMessage, decodeTimestampMs, getBytes } from "./protobuf.ts";
import type { ToolStepRecord } from "./steps.ts";

export const STEP_TYPE_PLANNER_RESPONSE = 15;

export interface StepTimestampRowInput {
  idx: number;
  step_type: number;
  step_payload: Uint8Array | null;
}

export interface StepTimestampRecord {
  stepIdx: number;
  stepType: number;
  createdAtMs: number | null;
  completedAtMs: number | null;
}

export type TurnTimestampSource = "planner" | "tool_fallback" | "none";

export interface TurnTimestampSpan {
  startMs: number | null;
  endMs: number | null;
  source: TurnTimestampSource;
}

function isValidEpochMs(ts: number | null | undefined): ts is number {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0;
}

/**
 * Decodes `meta.f1` (`createdAtMs`) and `meta.f8` (`completedAtMs`) from a step's
 * protobuf payload envelope (`step_payload.f5`).
 */
export function extractStepTimestampFromPayload(
  stepIdx: number,
  stepType: number,
  payload: Uint8Array | null,
): StepTimestampRecord | null {
  if (!payload || payload.length === 0) return null;
  try {
    const root = decodeMessage(payload);
    const metaBytes = getBytes(root, 5);
    if (!metaBytes) return null;
    const meta = decodeMessage(metaBytes);
    const rawCreated = decodeTimestampMs(getBytes(meta, 1));
    const rawCompleted = decodeTimestampMs(getBytes(meta, 8));
    const createdAtMs = isValidEpochMs(rawCreated) ? rawCreated : null;
    const completedAtMs = isValidEpochMs(rawCompleted) ? rawCompleted : null;
    if (createdAtMs === null && completedAtMs === null) return null;
    return { stepIdx, stepType, createdAtMs, completedAtMs };
  } catch {
    return null;
  }
}

/**
 * Extracts native `PLANNER_RESPONSE` (`step_type === 15`) start/end timestamps
 * indexed by `stepIdx`, without touching tool steps or external files.
 */
export function extractPlannerStepTimestamps(
  rows: readonly StepTimestampRowInput[],
): Map<number, StepTimestampRecord> {
  const map = new Map<number, StepTimestampRecord>();
  for (const r of rows) {
    if (r.step_type !== STEP_TYPE_PLANNER_RESPONSE) continue;
    const rec = extractStepTimestampFromPayload(r.idx, r.step_type, r.step_payload);
    if (rec) map.set(r.idx, rec);
  }
  return map;
}

function resolveToolFallbackSpan(tools: readonly ToolStepRecord[]): TurnTimestampSpan {
  let min: number | null = null;
  let max: number | null = null;
  for (const t of tools) {
    const start = isValidEpochMs(t.createdAtMs) ? t.createdAtMs : null;
    const end = isValidEpochMs(t.completedAtMs) ? t.completedAtMs : start;
    if (start !== null && (min === null || start < min)) min = start;
    if (end !== null && (max === null || end > max)) max = end;
  }
  const startMs = min ?? max;
  const endMs = max ?? min;
  if (startMs === null && endMs === null) {
    return { startMs: null, endMs: null, source: "none" };
  }
  return { startMs, endMs, source: "tool_fallback" };
}

/**
 * Resolves the authoritative `{ startMs, endMs }` span for a generation turn.
 * Priority: native `PLANNER_RESPONSE` (`step_type === 15`) -> `toolSteps` fallback -> `none`.
 */
export function resolveTurnTimestampSpan(
  stepIndices: readonly number[],
  plannerTimestamps: ReadonlyMap<number, StepTimestampRecord> | undefined,
  fallbackTools: readonly ToolStepRecord[],
): TurnTimestampSpan {
  if (plannerTimestamps && plannerTimestamps.size > 0) {
    for (const idx of stepIndices) {
      const rec = plannerTimestamps.get(idx);
      if (!rec) continue;
      const startMs = rec.createdAtMs ?? rec.completedAtMs;
      const endMs = rec.completedAtMs ?? rec.createdAtMs;
      if (startMs !== null || endMs !== null) {
        return { startMs, endMs, source: "planner" };
      }
    }
  }
  return resolveToolFallbackSpan(fallbackTools);
}

/**
 * Computes the strict idle gap between consecutive turns `T_{n-1}` and `T_n`
 * using `end(T_{n-1}) -> start(T_n)` semantics with zero carry-over.
 *
 * Returns `null` when either adjacent turn lacks a valid timestamp or when the
 * delta is negative (clock skew / overlap). Never skips back to `T_{n-2}`.
 */
export function computeStrictTurnGapMs(
  prev: TurnTimestampSpan | null,
  curr: TurnTimestampSpan,
): number | null {
  if (!prev) return null;
  const prevEnd = prev.endMs ?? prev.startMs;
  const currStart = curr.startMs;
  if (!isValidEpochMs(prevEnd) || !isValidEpochMs(currStart)) return null;
  const gap = currStart - prevEnd;
  if (!Number.isFinite(gap) || gap < 0) return null;
  return gap;
}
