import type { SessionSummary } from "../storage/driver.ts";
import type { SessionAnalysis } from "./analyzer.ts";
import type { ContextBreakdown } from "./context-breakdown.ts";
import { WRITE_TOOL_NAMES } from "./mine-normalize.ts";
import type { ToolStepRecord } from "./steps.ts";
import {
  normalizeRoleTag,
  normalizeTaskTitle,
  resolveSubagentDisplayLabel,
} from "./subagent-labels.ts";

export interface SubagentTreeNodeInput {
  summary: SessionSummary;
  analysis: SessionAnalysis;
  toolSteps: ToolStepRecord[];
  contextBreakdown?: ContextBreakdown;
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  stepErrorCount?: number;
  subagentType?: string | null;
  taskTitle?: string | null;
}

export interface SubagentTreeNode {
  id: string;
  shortId: string;
  title: string;
  taskTitle: string | null;
  role: "parent" | "subagent";
  agentName: string | null;
  primaryModel: string | null;
  models: string[];
  turns: number;
  t0Fresh: number;
  peakContextTokens: number;
  currentContextTokens: number;
  totalFreshInput: number;
  totalCacheRead: number;
  totalOutput: number;
  totalThinking: number;
  totalReply: number;
  mcpCalls: number;
  writeCalls: number;
  shellCalls: number;
  errorCount: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
  durationMs: number | null;
  statusNote: string | null;
}

export interface SubagentTreeRollup {
  subagentCount: number;
  zeroTurnCount: number;
  parentPeakContextTokens: number;
  maxChildPeakContextTokens: number;
  childrenFreshInput: number;
  childrenCacheRead: number;
  childrenOutput: number;
  childrenThinking: number;
  childrenReply: number;
  combinedTurns: number;
  combinedFreshInput: number;
  combinedCacheRead: number;
  combinedOutput: number;
  combinedThinking: number;
  combinedReply: number;
  combinedMcpCalls: number;
  combinedWriteCalls: number;
  combinedShellCalls: number;
  combinedErrors: number;
}

export interface SubagentTreeReport {
  parentId: string;
  nodes: SubagentTreeNode[];
  rollup: SubagentTreeRollup;
}

function isMcpTool(toolName: string): boolean {
  return toolName === "call_mcp_tool" || toolName.startsWith("mcp_");
}

function isToolError(s: ToolStepRecord): boolean {
  return s.isError ?? (s.hasError || s.status === 4 || s.status === 7);
}

function resolveDisplayMeta(
  input: SubagentTreeNodeInput,
  role: "parent" | "subagent",
): { title: string; taskTitle: string | null; agentName: string | null } {
  const agentName =
    normalizeRoleTag(input.summary.agentName || input.subagentType) || null;
  const rawTask = normalizeTaskTitle(
    input.taskTitle ?? input.summary.taskTitle,
    agentName,
    input.summary.conversationId,
  );
  if (role === "subagent") {
    const label = resolveSubagentDisplayLabel({
      conversationId: input.summary.conversationId,
      title: input.summary.title,
      taskTitle: rawTask || null,
      agentName,
      fallback: input.summary.title.trim() || "(sem título)",
    });
    return { title: label, taskTitle: rawTask || null, agentName };
  }
  const rawTitle = input.summary.title.trim();
  const title =
    rawTitle && rawTitle !== "(sem título)" && rawTitle !== "(direto do .db)"
      ? rawTitle
      : resolveSubagentDisplayLabel({
          conversationId: input.summary.conversationId,
          title: rawTitle,
          taskTitle: rawTask || null,
          agentName,
          fallback: rawTitle || "(sem título)",
        });
  return { title, taskTitle: rawTask || null, agentName };
}

function resolveWindow(input: SubagentTreeNodeInput): {
  startedAtMs: number | null;
  endedAtMs: number | null;
  durationMs: number | null;
} {
  let startedAtMs = input.startedAtMs ?? null;
  let endedAtMs = input.endedAtMs ?? null;

  if (startedAtMs === null || endedAtMs === null) {
    for (const s of input.toolSteps) {
      for (const ts of [s.createdAtMs, s.completedAtMs]) {
        if (ts !== null && Number.isFinite(ts) && ts > 0) {
          if (startedAtMs === null || ts < startedAtMs) startedAtMs = ts;
          if (endedAtMs === null || ts > endedAtMs) endedAtMs = ts;
        }
      }
    }
  }

  if (endedAtMs === null && input.summary.lastModifiedTime) {
    const parsed = Date.parse(input.summary.lastModifiedTime);
    if (Number.isFinite(parsed) && parsed > 0) {
      endedAtMs = parsed;
      startedAtMs ??= parsed;
    }
  }

  const durationMs =
    startedAtMs !== null && endedAtMs !== null ? Math.max(0, endedAtMs - startedAtMs) : null;
  return { startedAtMs, endedAtMs, durationMs };
}

function buildStatusNote(turns: number, errorCount: number): string | null {
  if (turns === 0) {
    return errorCount > 0 ? "0 turns / failed" : "0 turns";
  }
  if (errorCount > 0) {
    return `${errorCount} ${errorCount === 1 ? "error" : "errors"}`;
  }
  return null;
}

function buildNode(input: SubagentTreeNodeInput, role: "parent" | "subagent"): SubagentTreeNode {
  const { summary, analysis, toolSteps, contextBreakdown } = input;
  let mcpCalls = 0;
  let writeCalls = 0;
  let shellCalls = 0;
  let toolErrorCount = 0;

  for (const s of toolSteps) {
    if (isMcpTool(s.toolName)) mcpCalls += 1;
    else if (WRITE_TOOL_NAMES.has(s.toolName)) writeCalls += 1;
    else if (s.toolName === "run_command") shellCalls += 1;
    if (isToolError(s)) toolErrorCount += 1;
  }

  const errorCount = Math.max(toolErrorCount, input.stepErrorCount ?? 0);
  const { startedAtMs, endedAtMs, durationMs } = resolveWindow(input);
  const lastTurnTokens =
    analysis.turns.length > 0 ? analysis.turns[analysis.turns.length - 1]!.totalInputTokens : 0;
  const currentContextTokens =
    analysis.turnCount > 0 ? (contextBreakdown?.currentContextTokens ?? lastTurnTokens) : 0;

  const displayMeta = resolveDisplayMeta(input, role);

  return {
    id: summary.conversationId,
    shortId: summary.conversationId.slice(0, 8),
    title: displayMeta.title,
    taskTitle: displayMeta.taskTitle,
    role,
    agentName: displayMeta.agentName,
    primaryModel: analysis.turnCount > 0 ? analysis.primaryModel : null,
    models: analysis.turnCount > 0 ? [...analysis.models] : [],
    turns: analysis.turnCount,
    t0Fresh: analysis.turn0FreshInput,
    peakContextTokens: analysis.peakInputTokens,
    currentContextTokens,
    totalFreshInput: analysis.totalFreshInput,
    totalCacheRead: analysis.totalCacheRead,
    totalOutput: analysis.totalOutput,
    totalThinking: analysis.totalThinking,
    totalReply: analysis.totalReply,
    mcpCalls,
    writeCalls,
    shellCalls,
    errorCount,
    startedAtMs,
    endedAtMs,
    durationMs,
    statusNote: buildStatusNote(analysis.turnCount, errorCount),
  };
}

function compareChildrenChronologically(a: SubagentTreeNode, b: SubagentTreeNode): number {
  const aStart = a.startedAtMs ?? a.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  const bStart = b.startedAtMs ?? b.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  if (aStart !== bStart) return aStart - bStart;
  const aEnd = a.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  const bEnd = b.endedAtMs ?? Number.MAX_SAFE_INTEGER;
  if (aEnd !== bEnd) return aEnd - bEnd;
  return a.id.localeCompare(b.id);
}

/** Constrói o ViewModel puro de árvore Pai → Filhos diretos e rollup consolidado. */
export function buildSubagentTree(
  parent: SubagentTreeNodeInput,
  children: readonly SubagentTreeNodeInput[],
): SubagentTreeReport {
  const parentNode = buildNode(parent, "parent");
  const childNodes = children
    .map((c) => buildNode(c, "subagent"))
    .sort(compareChildrenChronologically);

  const nodes = [parentNode, ...childNodes];
  let maxChildPeakContextTokens = 0;
  let zeroTurnCount = 0;
  let childrenFreshInput = 0;
  let childrenCacheRead = 0;
  let childrenOutput = 0;
  let childrenThinking = 0;
  let childrenReply = 0;
  for (const c of childNodes) {
    if (c.peakContextTokens > maxChildPeakContextTokens) {
      maxChildPeakContextTokens = c.peakContextTokens;
    }
    if (c.turns === 0) zeroTurnCount += 1;
    childrenFreshInput += c.totalFreshInput;
    childrenCacheRead += c.totalCacheRead;
    childrenOutput += c.totalOutput;
    childrenThinking += c.totalThinking;
    childrenReply += c.totalReply;
  }

  let combinedTurns = 0;
  let combinedFreshInput = 0;
  let combinedCacheRead = 0;
  let combinedOutput = 0;
  let combinedThinking = 0;
  let combinedReply = 0;
  let combinedMcpCalls = 0;
  let combinedWriteCalls = 0;
  let combinedShellCalls = 0;
  let combinedErrors = 0;

  for (const n of nodes) {
    combinedTurns += n.turns;
    combinedFreshInput += n.totalFreshInput;
    combinedCacheRead += n.totalCacheRead;
    combinedOutput += n.totalOutput;
    combinedThinking += n.totalThinking;
    combinedReply += n.totalReply;
    combinedMcpCalls += n.mcpCalls;
    combinedWriteCalls += n.writeCalls;
    combinedShellCalls += n.shellCalls;
    combinedErrors += n.errorCount;
  }

  return {
    parentId: parentNode.id,
    nodes,
    rollup: {
      subagentCount: childNodes.length,
      zeroTurnCount,
      parentPeakContextTokens: parentNode.peakContextTokens,
      maxChildPeakContextTokens,
      childrenFreshInput,
      childrenCacheRead,
      childrenOutput,
      childrenThinking,
      childrenReply,
      combinedTurns,
      combinedFreshInput,
      combinedCacheRead,
      combinedOutput,
      combinedThinking,
      combinedReply,
      combinedMcpCalls,
      combinedWriteCalls,
      combinedShellCalls,
      combinedErrors,
    },
  };
}
