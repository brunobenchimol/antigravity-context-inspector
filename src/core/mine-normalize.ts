import type { ToolStepRecord } from "./steps.ts";

export { normalizeCommandLine } from "./mine-command.ts";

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
