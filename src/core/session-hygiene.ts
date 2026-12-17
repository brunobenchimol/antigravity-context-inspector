import type { SessionAnalysis } from "./analyzer.ts";
import type { ContextBreakdown } from "./context-breakdown.ts";
import {
  buildStepAttributionMap,
  computeIdleSplit,
  DEFAULT_BASELINE_T0,
  extractReadBreakdownSummary,
  type ReadBreakdownSummary,
  type StepAttribution,
} from "./mine-attribution.ts";
import { normalizeCommandLine } from "./mine-command.ts";
import {
  classifySessionProfile,
  extractStepFilePath,
  isBrainArtifact,
  isTransientArtifact,
  normalizeSlashPath,
  READ_TOOL_NAMES,
  toWorkspaceRelativePath,
  WRITE_TOOL_NAMES,
  type PrimaryProfile,
} from "./mine-normalize.ts";
import type { ToolStepRecord } from "./steps.ts";

export { DEFAULT_BASELINE_T0, type ReadBreakdownSummary, type StepAttribution };

const EDIT_ONLY_TOOLS = new Set(["edit_file", "replace_file_content", "multi_replace_file_content"]);
const WRITE_ONLY_TOOLS = new Set(["write_file", "write_to_file"]);

export type HygieneAlertSeverity = "OK" | "WARN" | "HIGH";

export type HygieneAlertCode =
  | "IMPLICIT_STEP0_PROBE"
  | "INLINE_SCRIPT_HEAVY"
  | "HIGH_CMD_ERROR_RATE"
  | "WRITE_FILE_ERRORS"
  | "ARTIFACT_BLOAT"
  | "DUPLICATE_READ_BLOAT";

export interface HygieneAlert {
  code: HygieneAlertCode;
  severity: HygieneAlertSeverity;
  message: string;
}

export interface HygieneEarlyReadItem {
  path: string;
  reads: number;
  deltaTokens: number;
  auc: number;
}

export interface HygieneCommandStat {
  bucket: string;
  calls: number;
  errors: number;
  errorRate: number;
  deltaTokens: number;
  auc: number;
}

export interface HygieneCommandChain {
  chain: string;
  kind: "bigram" | "trigram";
  occurrences: number;
}

export interface HygieneEditedFileStat {
  path: string;
  editCalls: number;
  writeCalls: number;
  errors: number;
  deltaTokens: number;
  auc: number;
}

export interface SessionHygieneOptions {
  workspaceUris?: string[];
  baselineT0?: number;
  baselineSource?: string;
  domainPath?: string;
}

export interface SessionHygieneReport {
  conversationId: string;
  title: string;
  identity: {
    profile: PrimaryProfile;
    bitmask: number;
    t0Fresh: number;
    baselineT0: number;
    baselineSource: string;
    idleT0FreshEst: number;
    idleT0CacheEst: number;
    mcpCalls: number;
  };
  step0: {
    usedSubagent: boolean;
    subagentCount: number;
    subagentDelta: number;
    implicitProbeT1T3: boolean;
    earlyReadAuc: number;
    topEarlyReads: HygieneEarlyReadItem[];
  };
  commands: {
    topCommands: HygieneCommandStat[];
    inlineScriptSharePct: number;
    inlineScriptCalls: number;
    totalCommandCalls: number;
    topChains: HygieneCommandChain[];
  };
  writeChurn: {
    topEditedFiles: HygieneEditedFileStat[];
    writeFileErrors: number;
  };
  activeWindow: ReadBreakdownSummary;
  alerts: HygieneAlert[];
}

function isInlineBucket(bucket: string): boolean {
  return bucket.endsWith(":inline_script") || bucket === "ps:inventory";
}

function buildHygieneAlerts(params: {
  implicitProbeT1T3: boolean;
  earlyReadAuc: number;
  inlineScriptSharePct: number;
  inlineScriptCalls: number;
  topCommands: HygieneCommandStat[];
  writeFileErrors: number;
  maxBrainArtifactDelta: number;
  maxBrainArtifactPath: string;
  activeWindow: ReadBreakdownSummary;
}): HygieneAlert[] {
  const alerts: HygieneAlert[] = [];

  if (params.implicitProbeT1T3 || params.earlyReadAuc > 1_000_000) {
    alerts.push({
      code: "IMPLICIT_STEP0_PROBE",
      severity: "WARN",
      message: params.implicitProbeT1T3
        ? `Implicit Step 0 probe detected (T1-T3 reads >= 5 before write, AUC ${params.earlyReadAuc.toLocaleString("en-US")}).`
        : `High Step 0 read AUC (${params.earlyReadAuc.toLocaleString("en-US")} > 1,000,000).`,
    });
  } else {
    alerts.push({ code: "IMPLICIT_STEP0_PROBE", severity: "OK", message: "No implicit Step 0 probe." });
  }

  if (params.inlineScriptSharePct >= 50 || params.inlineScriptCalls >= 10) {
    alerts.push({
      code: "INLINE_SCRIPT_HEAVY",
      severity: "HIGH",
      message: `Heavy inline scripts: ${params.inlineScriptCalls} calls (${params.inlineScriptSharePct.toFixed(1)}% of commands).`,
    });
  } else if (params.inlineScriptSharePct >= 30 || params.inlineScriptCalls >= 5) {
    alerts.push({
      code: "INLINE_SCRIPT_HEAVY",
      severity: "WARN",
      message: `Elevated inline scripts: ${params.inlineScriptCalls} calls (${params.inlineScriptSharePct.toFixed(1)}% of commands).`,
    });
  } else {
    alerts.push({ code: "INLINE_SCRIPT_HEAVY", severity: "OK", message: "Inline script share within threshold." });
  }

  const noisyCmd = params.topCommands.find((c) => c.calls >= 3 && c.errorRate >= 0.3);
  if (noisyCmd) {
    alerts.push({
      code: "HIGH_CMD_ERROR_RATE",
      severity: "WARN",
      message: `Bucket "${noisyCmd.bucket}" failed ${noisyCmd.errors}/${noisyCmd.calls} times (${(noisyCmd.errorRate * 100).toFixed(1)}%).`,
    });
  } else {
    alerts.push({ code: "HIGH_CMD_ERROR_RATE", severity: "OK", message: "Command error rates below 30%." });
  }

  if (params.writeFileErrors > 0) {
    alerts.push({
      code: "WRITE_FILE_ERRORS",
      severity: "HIGH",
      message: `${params.writeFileErrors} write_file tool error(s) detected.`,
    });
  } else {
    alerts.push({ code: "WRITE_FILE_ERRORS", severity: "OK", message: "Zero write_file errors." });
  }

  if (params.maxBrainArtifactDelta > 5_000) {
    const shortName = params.maxBrainArtifactPath.split("/").pop() ?? params.maxBrainArtifactPath;
    alerts.push({
      code: "ARTIFACT_BLOAT",
      severity: "WARN",
      message: `Brain artifact "${shortName}" added +${params.maxBrainArtifactDelta.toLocaleString("en-US")} tokens (> 5,000).`,
    });
  } else {
    alerts.push({ code: "ARTIFACT_BLOAT", severity: "OK", message: "Brain artifacts within token budget." });
  }

  const dupPct = params.activeWindow.duplicateSharePct;
  const dupTok = params.activeWindow.duplicateReadsTokens;
  if (dupPct >= 30 || dupTok >= 50_000) {
    alerts.push({
      code: "DUPLICATE_READ_BLOAT",
      severity: "HIGH",
      message: `Severe duplicate file reads: ${dupTok.toLocaleString("en-US")} tokens (${dupPct.toFixed(1)}% of context).`,
    });
  } else if (dupPct >= 15 || dupTok >= 20_000) {
    alerts.push({
      code: "DUPLICATE_READ_BLOAT",
      severity: "WARN",
      message: `Duplicate file reads: ${dupTok.toLocaleString("en-US")} tokens (${dupPct.toFixed(1)}% of context).`,
    });
  } else {
    alerts.push({ code: "DUPLICATE_READ_BLOAT", severity: "OK", message: "Duplicate file reads within threshold." });
  }

  return alerts;
}

/**
 * Pure ViewModel combining empirical pattern mining signals, Step 0 telemetry,
 * normalized command chains, write churn, and active-window duplicate reads.
 */
export function buildSessionHygiene(
  analysis: SessionAnalysis,
  steps: readonly ToolStepRecord[],
  breakdown: ContextBreakdown,
  options: SessionHygieneOptions = {},
): SessionHygieneReport {
  const wsRoots = options.workspaceUris ?? [];
  const baselineT0 =
    typeof options.baselineT0 === "number" && Number.isFinite(options.baselineT0) && options.baselineT0 > 0
      ? Math.round(options.baselineT0)
      : DEFAULT_BASELINE_T0;
  const baselineSource =
    options.baselineSource ??
    (typeof options.baselineT0 === "number" && options.baselineT0 > 0 ? "flag (--baseline-t0)" : "default (19_822)");

  const classified = classifySessionProfile(steps, options.domainPath);
  const idleSplit = computeIdleSplit(analysis, baselineT0, classified.mcpCalls);
  const stepAttr = buildStepAttributionMap(analysis);
  const sortedSteps = [...steps].sort((a, b) => a.stepIdx - b.stepIdx);

  let firstWriteStepIdx: number | null = null;
  for (const s of sortedSteps) {
    if (WRITE_TOOL_NAMES.has(s.toolName)) {
      const rawPath = extractStepFilePath(s);
      if (rawPath && !isTransientArtifact(rawPath)) {
        firstWriteStepIdx = s.stepIdx;
        break;
      }
    }
  }

  let subagentDelta = 0;
  let earlyReadAuc = 0;
  let earlyReadsBeforeWrite = 0;
  let totalCommandCalls = 0;
  let inlineScriptCalls = 0;
  let writeFileErrors = 0;

  const earlyReadMap = new Map<string, { path: string; reads: number; deltaTokens: number; auc: number }>();
  const cmdMap = new Map<string, { calls: number; errors: number; deltaTokens: number; auc: number }>();
  const chainMap = new Map<string, { chain: string; kind: "bigram" | "trigram"; occurrences: number }>();
  const collapsedCmds: string[] = [];
  const editMap = new Map<
    string,
    { path: string; editCalls: number; writeCalls: number; errors: number; deltaTokens: number; auc: number }
  >();
  const brainDeltaMap = new Map<string, { path: string; deltaTokens: number }>();

  for (const s of sortedSteps) {
    const attr = stepAttr.get(s.stepIdx) ?? { turnIndex: null, deltaTokens: 0, auc: 0 };
    const isErr = s.isError ?? (s.hasError || s.status === 4 || s.status === 7);

    if (s.toolName === "run_command") {
      const rawCmd = s.commandLine ?? (s.target !== s.toolName ? s.target : "");
      const bucket = normalizeCommandLine(rawCmd, wsRoots);
      totalCommandCalls += 1;
      if (isInlineBucket(bucket)) inlineScriptCalls += 1;

      const cEntry = cmdMap.get(bucket) ?? { calls: 0, errors: 0, deltaTokens: 0, auc: 0 };
      cEntry.calls += 1;
      if (isErr) cEntry.errors += 1;
      cEntry.deltaTokens += attr.deltaTokens;
      cEntry.auc += attr.auc;
      cmdMap.set(bucket, cEntry);

      if (collapsedCmds[collapsedCmds.length - 1] !== bucket) collapsedCmds.push(bucket);
      continue;
    }

    if (s.toolName === "invoke_subagent") {
      subagentDelta += attr.deltaTokens;
      continue;
    }

    const isRead = READ_TOOL_NAMES.has(s.toolName);
    const isWrite = WRITE_TOOL_NAMES.has(s.toolName);
    if (!isRead && !isWrite) continue;

    if (WRITE_ONLY_TOOLS.has(s.toolName) && isErr) {
      writeFileErrors += 1;
    }

    const rawPath = extractStepFilePath(s);
    if (!rawPath) continue;

    if (isBrainArtifact(rawPath)) {
      const bNorm = normalizeSlashPath(rawPath);
      const bKey = bNorm.toLowerCase();
      const bEntry = brainDeltaMap.get(bKey) ?? { path: bNorm, deltaTokens: 0 };
      bEntry.deltaTokens += attr.deltaTokens;
      brainDeltaMap.set(bKey, bEntry);
      continue;
    }

    if (isTransientArtifact(rawPath)) continue;
    const relPath = toWorkspaceRelativePath(rawPath, wsRoots);

    if (isWrite) {
      const wKey = relPath.toLowerCase();
      const wEntry = editMap.get(wKey) ?? {
        path: relPath,
        editCalls: 0,
        writeCalls: 0,
        errors: 0,
        deltaTokens: 0,
        auc: 0,
      };
      if (EDIT_ONLY_TOOLS.has(s.toolName)) wEntry.editCalls += 1;
      else wEntry.writeCalls += 1;
      if (isErr) wEntry.errors += 1;
      wEntry.deltaTokens += attr.deltaTokens;
      wEntry.auc += attr.auc;
      editMap.set(wKey, wEntry);
      continue;
    }

    if (attr.turnIndex !== null && attr.turnIndex >= 1 && attr.turnIndex <= 3) {
      earlyReadAuc += attr.auc;
      if (firstWriteStepIdx === null || s.stepIdx < firstWriteStepIdx) earlyReadsBeforeWrite += 1;
      const rKey = relPath.toLowerCase();
      const rEntry = earlyReadMap.get(rKey) ?? { path: relPath, reads: 0, deltaTokens: 0, auc: 0 };
      rEntry.reads += 1;
      rEntry.deltaTokens += attr.deltaTokens;
      rEntry.auc += attr.auc;
      earlyReadMap.set(rKey, rEntry);
    }
  }

  for (let i = 0; i + 1 < collapsedCmds.length; i++) {
    const chain = `${collapsedCmds[i]!} → ${collapsedCmds[i + 1]!}`;
    const k = `2\0${chain}`;
    const e = chainMap.get(k) ?? { chain, kind: "bigram", occurrences: 0 };
    e.occurrences += 1;
    chainMap.set(k, e);
  }
  for (let i = 0; i + 2 < collapsedCmds.length; i++) {
    const chain = `${collapsedCmds[i]!} → ${collapsedCmds[i + 1]!} → ${collapsedCmds[i + 2]!}`;
    const k = `3\0${chain}`;
    const e = chainMap.get(k) ?? { chain, kind: "trigram", occurrences: 0 };
    e.occurrences += 1;
    chainMap.set(k, e);
  }

  const implicitProbeT1T3 = classified.subagentCalls === 0 && earlyReadsBeforeWrite >= 5;
  const topEarlyReads = [...earlyReadMap.values()]
    .sort((a, b) => b.auc - a.auc || b.reads - a.reads || a.path.localeCompare(b.path))
    .slice(0, 5);

  const topCommands: HygieneCommandStat[] = [...cmdMap.entries()]
    .map(([bucket, v]) => ({
      bucket,
      calls: v.calls,
      errors: v.errors,
      errorRate: v.calls > 0 ? v.errors / v.calls : 0,
      deltaTokens: v.deltaTokens,
      auc: v.auc,
    }))
    .sort((a, b) => b.auc - a.auc || b.calls - a.calls || a.bucket.localeCompare(b.bucket));

  const inlineScriptSharePct = totalCommandCalls > 0 ? (inlineScriptCalls / totalCommandCalls) * 100 : 0;

  const topChains = [...chainMap.values()]
    .filter((c) => c.occurrences >= 2)
    .sort((a, b) => b.occurrences - a.occurrences || a.chain.localeCompare(b.chain))
    .slice(0, 10);

  const topEditedFiles = [...editMap.values()]
    .sort((a, b) => b.auc - a.auc || b.editCalls + b.writeCalls - (a.editCalls + a.writeCalls))
    .slice(0, 15);

  let maxBrainArtifactDelta = 0;
  let maxBrainArtifactPath = "";
  for (const b of brainDeltaMap.values()) {
    if (b.deltaTokens > maxBrainArtifactDelta) {
      maxBrainArtifactDelta = b.deltaTokens;
      maxBrainArtifactPath = b.path;
    }
  }

  const activeWindow = extractReadBreakdownSummary(breakdown);
  const alerts = buildHygieneAlerts({
    implicitProbeT1T3,
    earlyReadAuc,
    inlineScriptSharePct,
    inlineScriptCalls,
    topCommands,
    writeFileErrors,
    maxBrainArtifactDelta,
    maxBrainArtifactPath,
    activeWindow,
  });

  return {
    conversationId: analysis.conversationId,
    title: analysis.title,
    identity: {
      profile: classified.profile,
      bitmask: classified.bitmask,
      t0Fresh: analysis.turn0FreshInput,
      baselineT0,
      baselineSource,
      idleT0FreshEst: idleSplit.idleFreshEst,
      idleT0CacheEst: idleSplit.idleCacheEst,
      mcpCalls: classified.mcpCalls,
    },
    step0: {
      usedSubagent: classified.subagentCalls > 0,
      subagentCount: classified.subagentCalls,
      subagentDelta,
      implicitProbeT1T3,
      earlyReadAuc,
      topEarlyReads,
    },
    commands: {
      topCommands,
      inlineScriptSharePct,
      inlineScriptCalls,
      totalCommandCalls,
      topChains,
    },
    writeChurn: {
      topEditedFiles,
      writeFileErrors,
    },
    activeWindow,
    alerts,
  };
}
