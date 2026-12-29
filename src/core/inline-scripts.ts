import type { SessionAnalysis } from "./analyzer.ts";
import { normalizeCommandLine } from "./mine-command.ts";
import type { ToolStepRecord } from "./steps.ts";

export type InlineScriptSubcategory =
  | "eval:js_ts"
  | "eval:python"
  | "ps:git_chained"
  | "ps:here_string"
  | "ps:search_inventory"
  | "ps:file_read"
  | "ps:file_mutate"
  | "ps:control_flow"
  | "shell:other_inline";

export interface InlineScriptEvent {
  sessionId: string;
  turnIndex: number | null;
  stepIdx: number;
  bucket: string;
  subcategory: InlineScriptSubcategory;
  isError: boolean;
  hasGitCommit: boolean;
  compactCommand: string;
}

export interface InlineScriptGroup {
  subcategory: InlineScriptSubcategory;
  primaryBucket: string;
  calls: number;
  sharePct: number;
  errors: number;
  gitCommitCalls: number;
  sessionCount: number;
  turnRefs: number[];
  sample: string;
}

export interface InlineScriptsReport {
  totalInlineCalls: number;
  totalInlineErrors: number;
  sessionCount: number;
  groups: InlineScriptGroup[];
  events: InlineScriptEvent[];
}

export interface BuildInlineScriptsOptions {
  includeEvents?: boolean;
}

export interface ExtractInlineScriptEventsInput {
  sessionId: string;
  analysis: SessionAnalysis;
  toolSteps: readonly ToolStepRecord[];
  workspaceUris?: readonly string[];
  maxCompactLen?: number;
}

const DEFAULT_MAX_COMPACT_LEN = 140;

const CMD_HEAD = "(?:^|[;&|\\n(={]\\s*(?:&\\s*)?)[\"']?(?:[^\\s;|&\"']*[/\\\\])?";
const JS_TS_EVAL_RE = new RegExp(
  `${CMD_HEAD}(?:bun|tsx)(?:\\.exe)?["']?(?:\\s+--?[A-Za-z0-9-]+)*\\s+(?:-e|--eval)\\b|` +
    `${CMD_HEAD}node(?:\\.exe)?["']?(?:\\s+--?[A-Za-z0-9-]+)*\\s+(?:-e|--eval|-p|--print)\\b|` +
    `${CMD_HEAD}deno(?:\\.exe)?["']?\\s+eval\\b|` +
    `\\|\\s*(?:&\\s*)?["']?(?:[^\\s;|&"']*[/\\\\])?(?:bun|node)(?:\\.exe)?["']?(?:\\s+run)?\\s+-\\s*(?:$|[;&|\\n)])`,
  "i",
);

const PY_EVAL_RE = new RegExp(
  `${CMD_HEAD}(?:python(?:3|2)?|py)(?:\\.exe)?["']?(?:\\s+--?[A-Za-z0-9.-]+)*\\s+-c\\b|` +
    `\\|\\s*(?:&\\s*)?["']?(?:[^\\s;|&"']*[/\\\\])?(?:python(?:3|2)?|py)(?:\\.exe)?["']?(?:\\s+--?[A-Za-z0-9.-]+)*\\s+-\\s*(?:$|[;&|\\n)])`,
  "i",
);

const GIT_GLOBAL_OPTS =
  "(?:\\s+(?:-[Cc]\\s+(?:\"[^\"]*\"|'[^']*'|\\S+)|--(?:no-pager|bare|literal-pathspecs)|--(?:git-dir|work-tree)=(?:\"[^\"]*\"|'[^']*'|\\S+)))*";
const GIT_SUBCMD_RE = new RegExp(
  `${CMD_HEAD}git(?:\\.exe)?["']?${GIT_GLOBAL_OPTS}\\s+[a-z][a-z0-9-]*\\b`,
  "i",
);
const GIT_COMMIT_RE = new RegExp(
  `${CMD_HEAD}git(?:\\.exe)?["']?${GIT_GLOBAL_OPTS}\\s+commit(?=$|[\\s;&|\\n)}])`,
  "i",
);

const PS_HERESTRING_RE = /@'[\s\S]*?'@|@"[\s\S]*?"@/;
const PS_SEARCH_CMDLET_RE = /(?<![-\w])(?:Get-ChildItem|Select-String)\b/i;
const PS_DIR_LS_RE = /(?:^|[;&|\n(={]\s*)(?:dir|ls|gci|sls)\b/i;
const PS_SEARCH_PIPE_OR_FLAG_RE =
  /(?:-(?:Recurse|Filter|Include|Exclude|File|Directory|Name|Path|Pattern|Depth)\b|\|\s*(?:\?|%|Where-Object|Select-Object|ForEach-Object|Sort-Object|Measure-Object|Group-Object|Select-String|Format-Table|Out-String)\b)/i;
const PS_FILE_READ_RE = /(?<![-\w])Get-Content\b|\[(?:System\.)?IO\.File\]::Read[A-Za-z]*\s*\(/i;
const PS_FILE_MUTATE_RE =
  /(?<![-\w])(?:Remove-Item|New-Item|Set-Content|Add-Content|Copy-Item|Move-Item|Rename-Item|Clear-Content)\b|\[(?:System\.)?IO\.File\]::(?:Write|Append|Delete|Copy|Move)[A-Za-z]*\s*\(/i;
const PS_CONTROL_FLOW_RE = /\b(?:foreach|ForEach-Object)\b|\bif\s*\(|\$[A-Za-z_][A-Za-z0-9_]*\s*=/i;

/** Returns true when a normalized command bucket belongs to the inline-script family. */
export function isInlineScriptBucket(bucket: string): boolean {
  return bucket.endsWith(":inline_script") || bucket === "ps:inventory";
}

function stripOuterQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length < 2) return s;
  const first = s[0];
  const last = s[s.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    const inner = s.slice(1, -1);
    return first === '"' ? inner.replace(/\\"/g, '"') : inner;
  }
  return s;
}

function unwrapOuterShell(rawCmd: string): string {
  let cmd = rawCmd.trim();
  for (let i = 0; i < 3; i++) {
    const psMatch =
      /^(?:powershell|pwsh)(?:\.exe)?(?:\s+-(?:NoProfile|nop|NonInteractive|noni|NoLogo|nol|Sta|Mta)|(?:\s+-(?:ExecutionPolicy|ep|WindowStyle|w|InputFormat|OutputFormat)\s+\S+))*\s+(?:-Command|-c)\s+([\s\S]+)$/i.exec(
        cmd,
      );
    if (psMatch) {
      cmd = stripOuterQuotes(psMatch[1]!);
      continue;
    }
    const bashMatch = /^(?:bash|sh|zsh)(?:\.exe)?\s+-(?:l?c|c)\s+([\s\S]+)$/i.exec(cmd);
    if (bashMatch) {
      cmd = stripOuterQuotes(bashMatch[1]!);
      continue;
    }
    const cmdMatch = /^cmd(?:\.exe)?\s+\/[ck]\s+([\s\S]+)$/i.exec(cmd);
    if (cmdMatch) {
      cmd = stripOuterQuotes(cmdMatch[1]!);
      continue;
    }
    break;
  }
  return cmd.trim();
}

/** Detects a genuine `git commit` subcommand invocation while ignoring refspecs like `v2.0.0^{commit}`. */
export function hasRealGitCommit(rawCmd: string): boolean {
  const unwrapped = unwrapOuterShell(rawCmd);
  return GIT_COMMIT_RE.test(unwrapped);
}

/**
 * Deterministically assigns an intention-based subcategory to a command already classified
 * in an inline bucket (`*:inline_script` or `ps:inventory`), strictly following SPEC 0012 priority.
 */
export function classifyInlineScriptSubcategory(
  rawCmd: string,
  bucket: string,
): { subcategory: InlineScriptSubcategory; hasGitCommit: boolean } {
  const cmd = unwrapOuterShell(rawCmd);

  // 1. JS/TS inline eval
  if (JS_TS_EVAL_RE.test(cmd) || bucket === "bun:inline_script" || bucket === "node:inline_script") {
    return { subcategory: "eval:js_ts", hasGitCommit: false };
  }

  // 2. Python inline eval
  if (PY_EVAL_RE.test(cmd) || bucket === "py:inline_script") {
    return { subcategory: "eval:python", hasGitCommit: false };
  }

  // 3. PowerShell chained with git <subcmd>
  if (GIT_SUBCMD_RE.test(cmd)) {
    return { subcategory: "ps:git_chained", hasGitCommit: GIT_COMMIT_RE.test(cmd) };
  }

  // 4. PowerShell here-strings outside eval / git chains
  if (PS_HERESTRING_RE.test(cmd)) {
    return { subcategory: "ps:here_string", hasGitCommit: false };
  }

  // 5. PowerShell search & inventory
  if (
    bucket === "ps:inventory" ||
    PS_SEARCH_CMDLET_RE.test(cmd) ||
    (PS_DIR_LS_RE.test(cmd) && PS_SEARCH_PIPE_OR_FLAG_RE.test(cmd))
  ) {
    return { subcategory: "ps:search_inventory", hasGitCommit: false };
  }

  // 6. PowerShell file reads
  if (PS_FILE_READ_RE.test(cmd)) {
    return { subcategory: "ps:file_read", hasGitCommit: false };
  }

  // 7. PowerShell file mutations
  if (PS_FILE_MUTATE_RE.test(cmd)) {
    return { subcategory: "ps:file_mutate", hasGitCommit: false };
  }

  // 8. PowerShell control flow / variable assignments
  if (PS_CONTROL_FLOW_RE.test(cmd)) {
    return { subcategory: "ps:control_flow", hasGitCommit: false };
  }

  // 9. Fallback
  return { subcategory: "shell:other_inline", hasGitCommit: false };
}

function foldHereStrings(input: string): string {
  return input.replace(/@(['"])([\s\S]*?)\1@/g, (_match, _quote: string, body: string) => {
    const trimmed = body.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
    const lines = trimmed.length === 0 ? 0 : trimmed.split(/\r?\n/).length;
    return `<here-string: ${lines} lines>`;
  });
}

/**
 * Safely compacts a raw inline command for report tables and LLM consumption:
 * folds PowerShell here-strings to `<here-string: N lines>`, collapses line breaks
 * into ` ↵ `, compresses whitespace, and truncates at `maxLen` (default 140) chars.
 */
export function compactInlineCommand(rawCmd: string, maxLen = DEFAULT_MAX_COMPACT_LEN): string {
  const folded = foldHereStrings(rawCmd);
  const collapsed = folded
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join(" ↵ ");

  if (collapsed.length <= maxLen) return collapsed;
  const limit = Math.max(1, maxLen - 1);
  return `${collapsed.slice(0, limit).trimEnd()}…`;
}

/** Extracts chronological inline-script events from a single analyzed session. */
export function extractInlineScriptEvents(input: ExtractInlineScriptEventsInput): InlineScriptEvent[] {
  const { sessionId, analysis, toolSteps } = input;
  const wsRoots = input.workspaceUris ? [...input.workspaceUris] : [];
  const injectionTurnByStepIdx = new Map<number, number>();
  for (const t of analysis.turns) {
    for (const pt of t.precedingTools) {
      injectionTurnByStepIdx.set(pt.stepIdx, t.genIdx);
    }
  }
  const sortedSteps = [...toolSteps].sort((a, b) => a.stepIdx - b.stepIdx);
  const events: InlineScriptEvent[] = [];

  for (const s of sortedSteps) {
    if (s.toolName !== "run_command") continue;
    const rawCmd = s.commandLine ?? (s.target !== s.toolName ? s.target : "");
    const bucket = normalizeCommandLine(rawCmd, wsRoots);
    if (!isInlineScriptBucket(bucket)) continue;

    const isError = s.isError ?? (s.hasError || s.status === 4 || s.status === 7);
    const { subcategory, hasGitCommit } = classifyInlineScriptSubcategory(rawCmd, bucket);
    const turnIndex = injectionTurnByStepIdx.get(s.stepIdx) ?? null;

    events.push({
      sessionId,
      turnIndex,
      stepIdx: s.stepIdx,
      bucket,
      subcategory,
      isError,
      hasGitCommit,
      compactCommand: compactInlineCommand(rawCmd, input.maxCompactLen),
    });
  }

  return events;
}

/** Aggregates inline-script events into a pure ViewModel (GROUP BY subcategory + chronological events). */
export function buildInlineScriptsReport(
  events: readonly InlineScriptEvent[],
  opts: BuildInlineScriptsOptions = {},
): InlineScriptsReport {
  const includeEvents = opts.includeEvents ?? true;
  const allSessions = new Set<string>();
  let totalInlineErrors = 0;

  const groupMap = new Map<
    InlineScriptSubcategory,
    {
      subcategory: InlineScriptSubcategory;
      bucketCounts: Map<string, number>;
      calls: number;
      errors: number;
      gitCommitCalls: number;
      sessions: Set<string>;
      turnSet: Set<number>;
      sample: string;
    }
  >();

  for (const ev of events) {
    allSessions.add(ev.sessionId);
    if (ev.isError) totalInlineErrors += 1;

    const entry = groupMap.get(ev.subcategory) ?? {
      subcategory: ev.subcategory,
      bucketCounts: new Map<string, number>(),
      calls: 0,
      errors: 0,
      gitCommitCalls: 0,
      sessions: new Set<string>(),
      turnSet: new Set<number>(),
      sample: ev.compactCommand,
    };
    entry.calls += 1;
    if (ev.isError) entry.errors += 1;
    if (ev.hasGitCommit) entry.gitCommitCalls += 1;
    entry.sessions.add(ev.sessionId);
    if (ev.turnIndex !== null) entry.turnSet.add(ev.turnIndex);
    entry.bucketCounts.set(ev.bucket, (entry.bucketCounts.get(ev.bucket) ?? 0) + 1);
    if (!entry.sample && ev.compactCommand) entry.sample = ev.compactCommand;
    groupMap.set(ev.subcategory, entry);
  }

  const totalInlineCalls = events.length;
  const groups: InlineScriptGroup[] = [...groupMap.values()]
    .map((g) => {
      let primaryBucket = "";
      let maxBucketCalls = -1;
      for (const [b, count] of g.bucketCounts.entries()) {
        if (count > maxBucketCalls || (count === maxBucketCalls && b.localeCompare(primaryBucket) < 0)) {
          maxBucketCalls = count;
          primaryBucket = b;
        }
      }
      return {
        subcategory: g.subcategory,
        primaryBucket,
        calls: g.calls,
        sharePct: totalInlineCalls > 0 ? (g.calls / totalInlineCalls) * 100 : 0,
        errors: g.errors,
        gitCommitCalls: g.gitCommitCalls,
        sessionCount: g.sessions.size,
        turnRefs: [...g.turnSet].sort((a, b) => a - b),
        sample: g.sample,
      };
    })
    .sort((a, b) => b.calls - a.calls || b.errors - a.errors || a.subcategory.localeCompare(b.subcategory));

  return {
    totalInlineCalls,
    totalInlineErrors,
    sessionCount: allSessions.size,
    groups,
    events: includeEvents ? [...events] : [],
  };
}
