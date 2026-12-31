import { join } from "node:path";
import type { MineSessionInput } from "../core/mine.ts";
import type {
  DbFileSignature,
  LiveConversationRaw,
  RecentDbEntry,
  SessionSummary,
  SummaryHint,
} from "../storage/node-sqlite.ts";
import { decodeSessionWithBreakdown } from "./breakdown.ts";

/** Builds a normalized `SessionSummary` from a DB entry and optional summary hint. */
export function toSessionSummary(
  conversationId: string,
  mtimeMs: number,
  hint: SummaryHint | null | undefined,
): SessionSummary {
  const isoFallback = mtimeMs > 0 ? new Date(mtimeMs).toISOString() : "";
  if (!hint) {
    return {
      conversationId,
      title: conversationId.slice(0, 8),
      stepCount: 0,
      lastModifiedTime: isoFallback,
      workspaceUris: [],
      parentConversationId: "",
    };
  }
  return {
    conversationId: hint.conversationId,
    title: hint.title || hint.conversationId.slice(0, 8),
    stepCount: hint.stepCount ?? 0,
    lastModifiedTime: hint.lastModifiedTime || isoFallback,
    workspaceUris: hint.workspaces,
    parentConversationId: hint.parentConversationId ?? "",
    ...(hint.agentName ? { agentName: hint.agentName } : {}),
    ...(hint.taskTitle ? { taskTitle: hint.taskTitle } : {}),
  };
}

/** Decodes a live WAL snapshot into a `MineSessionInput` with context breakdown. */
export function decodeMineSessionInput(
  summary: SessionSummary,
  raw: LiveConversationRaw,
): MineSessionInput {
  const parsedTs = summary.lastModifiedTime ? Date.parse(summary.lastModifiedTime) : NaN;
  const { analysis, toolSteps, breakdown, subagentType, taskTitle } = decodeSessionWithBreakdown(
    summary.conversationId,
    raw,
    Number.isFinite(parsedTs) ? parsedTs : raw.fileMtimeMs,
    summary.title,
  );
  return {
    summary,
    analysis,
    toolSteps,
    contextBreakdown: breakdown,
    startedAtMs: raw.stepWindowStats?.startedAtMs ?? null,
    endedAtMs: raw.stepWindowStats?.endedAtMs ?? null,
    stepErrorCount: raw.stepWindowStats?.stepErrorCount ?? 0,
    subagentType: subagentType ?? summary.agentName ?? null,
    taskTitle: summary.taskTitle ?? taskTitle ?? null,
  };
}

/** Fallback lookup on disk by exact DB filename or case-insensitive prefix match. */
export function findConversationDbByIdOrPrefix(
  conversationsDir: string,
  rawQuery: string,
  statDbSignature: (dbPath: string) => DbFileSignature | null,
  listAllConversations: (dir: string) => RecentDbEntry[],
): { id: string; sig: DbFileSignature } | null {
  const directSig = statDbSignature(join(conversationsDir, `${rawQuery}.db`));
  if (directSig) return { id: rawQuery, sig: directSig };
  const qLower = rawQuery.toLowerCase();
  const match = listAllConversations(conversationsDir).find((d) =>
    d.conversationId.toLowerCase().startsWith(qLower),
  );
  return match
    ? { id: match.conversationId, sig: { signature: match.signature, fileMtimeMs: match.mtimeMs } }
    : null;
}
