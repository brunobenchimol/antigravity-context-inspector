import type { ToolStepRecord } from "./steps.ts";

export const BIT_HAS_MCP = 1 << 0;
export const BIT_HAS_DOMAIN_PATH = 1 << 1;
export const BIT_HAS_CODE_WRITE = 1 << 2;
export const BIT_HAS_DOC_WRITE = 1 << 3;
export const BIT_HAS_SHELL = 1 << 4;
export const BIT_HAS_SUBAGENT = 1 << 5;

export type PrimaryProfile =
  | "MCP_OR_DOMAIN"
  | "CODE_ENG"
  | "DOCS_ONLY"
  | "PLAN_OR_AUDIT"
  | "OTHER";

export interface WorkspaceDescriptor {
  key: string;
  rawRoot: string;
  baseLabel: string;
}

export interface SessionProfileClassification {
  bitmask: number;
  profile: PrimaryProfile;
  mcpCalls: number;
  subagentCalls: number;
  shellCalls: number;
}

export const READ_TOOL_NAMES = new Set(["read_file", "view_file"]);
export const WRITE_TOOL_NAMES = new Set([
  "edit_file",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);

const CODE_WRITE_EXTS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".cs", ".csproj",
  ".py", ".ps1", ".sh", ".json", ".yml", ".yaml", ".toml", ".sql",
]);

const DOC_WRITE_EXTS = new Set([".md"]);

export function normalizeSlashPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^file:\/\/\//i, "").replace(/\\/g, "/");
  const collapsed = trimmed.replace(/\/{2,}/g, "/");
  if (/^[A-Z]:\//.test(collapsed)) {
    return collapsed[0]!.toLowerCase() + collapsed.slice(1);
  }
  return collapsed;
}

function toComparablePath(normPath: string): string {
  const mnt = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(normPath);
  const unified = mnt ? `${mnt[1]!.toLowerCase()}:/${mnt[2] ?? ""}` : normPath;
  return unified.toLowerCase();
}

export function buildWorkspaceDescriptor(workspaceUris: string[]): WorkspaceDescriptor {
  const first = workspaceUris.find((u) => u.trim().length > 0);
  if (!first) {
    return { key: "no_workspace", rawRoot: "", baseLabel: "NO_WORKSPACE" };
  }
  const norm = normalizeSlashPath(first).replace(/\/+$/, "");
  const key = toComparablePath(norm);
  const segments = norm.split("/").filter(Boolean);
  const baseLabel = segments[segments.length - 1] ?? norm;
  return { key, rawRoot: norm, baseLabel };
}

export function assignWorkspaceDisplayLabels(
  descriptors: WorkspaceDescriptor[],
): Map<string, string> {
  const uniqueByKey = new Map<string, WorkspaceDescriptor>();
  for (const d of descriptors) {
    if (!uniqueByKey.has(d.key)) uniqueByKey.set(d.key, d);
  }

  const baseCount = new Map<string, number>();
  for (const d of uniqueByKey.values()) {
    baseCount.set(d.baseLabel, (baseCount.get(d.baseLabel) ?? 0) + 1);
  }

  const labels = new Map<string, string>();
  for (const d of uniqueByKey.values()) {
    if (d.key === "no_workspace" || (baseCount.get(d.baseLabel) ?? 0) <= 1) {
      labels.set(d.key, d.baseLabel);
      continue;
    }
    const parts = d.rawRoot.split("/").filter(Boolean);
    const disambiguated = parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : d.rawRoot;
    labels.set(d.key, disambiguated);
  }
  return labels;
}

export function toWorkspaceRelativePath(rawPath: string, workspaceRoots: string[]): string {
  const normPath = normalizeSlashPath(rawPath);
  const cmpPath = toComparablePath(normPath);

  for (const root of workspaceRoots) {
    if (!root) continue;
    const normRoot = normalizeSlashPath(root).replace(/\/+$/, "");
    const cmpRoot = toComparablePath(normRoot);
    if (!cmpRoot) continue;
    if (cmpPath === cmpRoot) return ".";
    if (cmpPath.startsWith(`${cmpRoot}/`)) {
      const relLen = cmpPath.length - cmpRoot.length - 1;
      return normPath.slice(normPath.length - relLen);
    }
  }
  return normPath;
}

export function isBrainArtifact(rawPath: string): boolean {
  if (!rawPath) return false;
  const norm = normalizeSlashPath(rawPath);
  return /(?:^|\/)\.gemini\/antigravity\/brain\/[^/]+(?:\/|$)/i.test(norm);
}

export function isSpilledOutput(rawPath: string): boolean {
  if (!rawPath) return false;
  const norm = normalizeSlashPath(rawPath);
  return /(?:^|\/)\.system_generated\/steps\/[^/]+\/output\.txt$/i.test(norm);
}

export function isTransientArtifact(rawPath: string): boolean {
  return isBrainArtifact(rawPath) || isSpilledOutput(rawPath);
}

export function extractStepFilePath(step: ToolStepRecord): string {
  if (step.targetPath && step.targetPath.trim().length > 0) {
    return step.targetPath.trim();
  }
  if (step.target && step.target !== step.toolName) {
    return step.target.trim();
  }
  return "";
}

function getLowerExtension(filePath: string): string {
  const norm = normalizeSlashPath(filePath);
  const base = norm.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

export function classifySessionProfile(
  toolSteps: readonly ToolStepRecord[],
  domainPathSubstr?: string,
): SessionProfileClassification {
  const domainNeedle = domainPathSubstr?.trim().toLowerCase() ?? "";
  let bitmask = 0;
  let mcpCalls = 0;
  let subagentCalls = 0;
  let shellCalls = 0;

  for (const s of toolSteps) {
    if (s.toolName === "call_mcp_tool") {
      mcpCalls += 1;
      bitmask |= BIT_HAS_MCP;
      continue;
    }
    if (s.toolName === "run_command") {
      shellCalls += 1;
      bitmask |= BIT_HAS_SHELL;
      continue;
    }
    if (s.toolName === "invoke_subagent") {
      subagentCalls += 1;
      bitmask |= BIT_HAS_SUBAGENT;
      continue;
    }

    const isRead = READ_TOOL_NAMES.has(s.toolName);
    const isWrite = WRITE_TOOL_NAMES.has(s.toolName);
    if (!isRead && !isWrite) continue;

    const path = extractStepFilePath(s);
    if (!path) continue;
    if (domainNeedle && normalizeSlashPath(path).toLowerCase().includes(domainNeedle)) {
      bitmask |= BIT_HAS_DOMAIN_PATH;
    }
    if (isWrite && !isTransientArtifact(path)) {
      const ext = getLowerExtension(path);
      if (CODE_WRITE_EXTS.has(ext)) bitmask |= BIT_HAS_CODE_WRITE;
      else if (DOC_WRITE_EXTS.has(ext)) bitmask |= BIT_HAS_DOC_WRITE;
    }
  }

  let profile: PrimaryProfile = "OTHER";
  if ((bitmask & (BIT_HAS_MCP | BIT_HAS_DOMAIN_PATH)) !== 0) profile = "MCP_OR_DOMAIN";
  else if ((bitmask & BIT_HAS_CODE_WRITE) !== 0) profile = "CODE_ENG";
  else if ((bitmask & BIT_HAS_DOC_WRITE) !== 0) profile = "DOCS_ONLY";
  else profile = "PLAN_OR_AUDIT";

  return { bitmask, profile, mcpCalls, subagentCalls, shellCalls };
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

function unwrapWslCommand(cmd: string): string | null {
  const m = /^wsl(?:\.exe)?\s+(.*)$/i.exec(cmd);
  if (!m) return null;
  let rest = m[1]!.trim();
  if (!rest) return null;

  // Preserve informational `wsl -l` / `wsl --list` / `wsl --status`
  if (/^(?:-l|--list|--status|--version|--help)\b/i.test(rest)) return null;

  // Strip wsl flags like `-d <distro>`, `-u <user>`, `--cd <dir>`, `--`
  while (rest.length > 0) {
    const optVal = /^(?:-d|--distribution|-u|--user|--cd)\s+(?:"[^"]*"|'[^']*'|\S+)\s+(.*)$/i.exec(rest);
    if (optVal) {
      rest = optVal[1]!.trim();
      continue;
    }
    const bareOpt = /^(?:--exec|-e|--)\s+(.*)$/i.exec(rest);
    if (bareOpt) {
      rest = bareOpt[1]!.trim();
      continue;
    }
    break;
  }
  return rest || null;
}

function unwrapPowerShellCommand(cmd: string): string | null {
  const m = /^(?:powershell|pwsh)(?:\.exe)?\s+(.*)$/i.exec(cmd);
  if (!m) return null;
  let rest = m[1]!.trim();

  while (rest.length > 0) {
    const cmdFlag = /^(?:-Command|-c)\s+(.+)$/i.exec(rest);
    if (cmdFlag) {
      return stripOuterQuotes(cmdFlag[1]!);
    }
    const skipVal = /^-(?:ExecutionPolicy|ep|WindowStyle|w|InputFormat|OutputFormat)\s+\S+\s+(.*)$/i.exec(rest);
    if (skipVal) {
      rest = skipVal[1]!.trim();
      continue;
    }
    const skipFlag = /^-(?:NoProfile|nop|NonInteractive|noni|NoLogo|nol|Sta|Mta)\s+(.*)$/i.exec(rest);
    if (skipFlag) {
      rest = skipFlag[1]!.trim();
      continue;
    }
    break;
  }
  return null;
}

function unwrapShellWrappers(rawCmd: string): string {
  let cmd = rawCmd.trim();
  for (let i = 0; i < 4; i++) {
    const wslInner = unwrapWslCommand(cmd);
    if (wslInner !== null) {
      cmd = wslInner;
      continue;
    }
    const bashMatch = /^(?:bash|sh|zsh)(?:\.exe)?\s+-(?:l?c|c)\s+(.+)$/i.exec(cmd);
    if (bashMatch) {
      cmd = stripOuterQuotes(bashMatch[1]!);
      continue;
    }
    const psInner = unwrapPowerShellCommand(cmd);
    if (psInner !== null) {
      cmd = psInner;
      continue;
    }
    const cmdMatch = /^cmd(?:\.exe)?\s+\/[ck]\s+(.+)$/i.exec(cmd);
    if (cmdMatch) {
      cmd = stripOuterQuotes(cmdMatch[1]!);
      continue;
    }
    break;
  }

  // Strip trivial POSIX env/pwd preamble inside `bash -lc`
  while (/^(?:export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)|pwd)\s*(?:;|&&)\s*/i.test(cmd)) {
    cmd = cmd.replace(/^(?:export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)|pwd)\s*(?:;|&&)\s*/i, "");
  }
  return cmd.trim();
}

function extractFirstSegment(cmd: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote && cmd[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ";" || ch === "|" || ch === "\n") return cmd.slice(0, i).trim();
    if (ch === "&" && cmd[i + 1] === "&") return cmd.slice(0, i).trim();
  }
  return cmd.trim();
}

function tokenizeCommand(seg: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote) {
      if (ch === quote && seg[i - 1] !== "\\") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur.length > 0) { tokens.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function reduceBinaryName(token: string): string {
  const norm = token.replace(/\\/g, "/");
  const base = norm.includes("/") ? (norm.split("/").pop() ?? token) : token;
  return base.replace(/\.exe$/i, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function anonymizeText(input: string, workspaceRoots: string[]): string {
  let out = input;

  for (const root of workspaceRoots) {
    if (!root) continue;
    const normRoot = normalizeSlashPath(root).replace(/\/+$/, "");
    if (!normRoot) continue;
    const slashRe = new RegExp(escapeRegExp(normRoot), "gi");
    const backSlashRe = new RegExp(escapeRegExp(normRoot.replace(/\//g, "\\")), "gi");
    out = out.replace(slashRe, "<WS_PATH>").replace(backSlashRe, "<WS_PATH>");

    const winDrive = /^([a-z]):\/(.*)$/i.exec(normRoot);
    if (winDrive) {
      const mntForm = `/mnt/${winDrive[1]!.toLowerCase()}/${winDrive[2]}`;
      out = out.replace(new RegExp(escapeRegExp(mntForm), "gi"), "<WS_PATH>");
    }
  }

  // UUIDs first, then hex hashes >= 7 chars, then semver
  out = out.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    "<ID>",
  );
  out = out.replace(/(?<![A-Za-z0-9_-])[0-9a-f]{7,}(?![A-Za-z0-9_-])/gi, "<ID>");
  out = out.replace(/\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/g, "<VER>");
  return out;
}

const BUN_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);
const GIT_SUBCMDS = new Set([
  "status", "diff", "log", "commit", "add", "tag", "push", "checkout", "branch", "switch", "stash",
]);
const DOTNET_SUBCMDS = new Set(["test", "build", "publish", "run"]);
const DOTNET_RUN_VALUE_FLAGS = new Set([
  "--project", "-p", "--framework", "-f", "--configuration", "-c", "--runtime", "-r",
  "--launch-profile", "--property", "--verbosity", "-v", "--arch", "-a", "--os", "--artifacts-path",
]);
const BUN_TEST_VALUE_FLAGS = new Set([
  "--timeout", "--bail", "--concurrency", "--max-concurrency", "--rerun-each",
  "--seed", "--reporter", "--reporter-outfile",
]);

function normalizeDotnetRun(args: string[]): string {
  const sepIdx = args.indexOf("--");
  if (sepIdx >= 0) {
    for (const tok of args.slice(sepIdx + 1)) {
      if (/^--[A-Za-z0-9][A-Za-z0-9_-]*$/.test(tok)) {
        return `dotnet run ${tok}`;
      }
    }
  }

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") break;
    if (DOTNET_RUN_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok === "--no-build" || tok === "--no-restore" || tok === "--no-dependencies") {
      continue;
    }
    if (/^--[A-Za-z0-9][A-Za-z0-9_-]*$/.test(tok)) {
      return `dotnet run ${tok}`;
    }
  }
  return "dotnet run";
}

function isBunTestTargeted(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "-t" || tok === "--test-name-pattern" || tok === "--filter") return true;
    if (BUN_TEST_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (!tok.startsWith("-")) return true;
  }
  return false;
}

export function normalizeCommandLine(rawCmd: string, workspaceRoots: string[] = []): string {
  const unwrapped = unwrapShellWrappers(rawCmd);
  if (!unwrapped) return "(empty)";

  const fullAnon = anonymizeText(unwrapped, workspaceRoots);
  const firstSeg = extractFirstSegment(fullAnon) || fullAnon;
  const rawTokens = tokenizeCommand(firstSeg);
  if (rawTokens.length === 0) return "(empty)";

  const bin = reduceBinaryName(rawTokens[0]!);
  const binLower = bin.toLowerCase();
  const rest = rawTokens.slice(1);

  if (BUN_RUNNERS.has(binLower) && rest[0] === "run" && rest[1]) {
    const script = rest[1].includes("/") || rest[1].includes("\\") || rest[1].includes("<WS_PATH>")
      ? "<script_path>"
      : rest[1];
    return `${binLower} run ${script}`;
  }

  if (binLower === "bun" && rest[0] === "test") {
    return isBunTestTargeted(rest.slice(1)) ? "bun test (targeted)" : "bun test (full)";
  }

  if (binLower === "bun" && (rest[0] === "-e" || rest[0] === "--eval")) {
    return "bun -e <inline>";
  }

  if (binLower === "dotnet" && rest[0] && DOTNET_SUBCMDS.has(rest[0])) {
    return rest[0] === "run" ? normalizeDotnetRun(rest.slice(1)) : `dotnet ${rest[0]}`;
  }

  if (binLower === "git") {
    let subIdx = 0;
    if (rest[0] === "-C" && rest[1]) subIdx = 2;
    const sub = rest[subIdx];
    if (sub && GIT_SUBCMDS.has(sub)) {
      return `git ${sub}`;
    }
  }

  if (/\bGet-ChildItem\b/i.test(fullAnon)) {
    return "ps:inventory";
  }
  if (/\$[A-Za-z_][A-Za-z0-9_]*\s*=|\bSelect-String\b|\bforeach\b/i.test(fullAnon)) {
    return "ps:inline_script";
  }

  const normalizedTokens = [bin, ...rest];
  const nonFlags = normalizedTokens.filter((t) => !t.startsWith("-"));
  if (nonFlags.length <= 1) {
    return nonFlags[0] ?? bin;
  }
  const second = nonFlags[1]!;
  const cleanSecond =
    second.includes("/") || second.includes("\\") || second.includes("<WS_PATH>") || second.startsWith("~")
      ? "<PATH>"
      : second;
  return `${nonFlags[0]} ${cleanSecond}`;
}
