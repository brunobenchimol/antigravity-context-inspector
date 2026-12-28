import { decodeMessage, getBytes, getString } from "./protobuf.ts";

export interface SubagentMeta {
  agentName?: string;
  taskTitle?: string;
}

export interface SubagentLabelInput {
  conversationId: string;
  title?: string | null;
  taskTitle?: string | null;
  agentName?: string | null;
  subagentType?: string | null;
  fallback?: string;
}

export interface InvokeSubagentCallLike {
  toolName: string;
  argsJson?: string | null;
  resultText?: string | null;
}

const PLACEHOLDER_TITLES = new Set(["(sem título)", "(direto do .db)"]);
const UUID_RESULT_RE = /"conversationId"\s*:\s*"([^"]+)"/;

function collapseSpaces(raw: string): string {
  return raw.replace(/\r?\n+/g, " ").replace(/[ \t]{2,}/g, " ").trim();
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

export function isPlaceholderTitle(raw: string | null | undefined): boolean {
  const clean = collapseSpaces(raw ?? "");
  return !clean || PLACEHOLDER_TITLES.has(clean.toLowerCase());
}

export function isRedundantSessionLabel(
  label: string | null | undefined,
  conversationId?: string | null,
): boolean {
  const clean = collapseSpaces(label ?? "");
  if (!clean || PLACEHOLDER_TITLES.has(clean.toLowerCase())) return true;
  const norm = clean.toLowerCase();
  const normId = (conversationId ?? "").trim().toLowerCase();
  if (!normId) return false;
  return norm === normId || norm === normId.slice(0, 8);
}

export function normalizeRoleTag(raw: string | null | undefined): string {
  return collapseSpaces(raw ?? "").replace(/^\[+|\]+$/g, "").trim();
}

export function normalizeTaskTitle(
  raw: string | null | undefined,
  role?: string | null,
  conversationId?: string | null,
): string {
  const clean = collapseSpaces(raw ?? "");
  if (!clean || isRedundantSessionLabel(clean, conversationId)) return "";
  const cleanRole = normalizeRoleTag(role);
  if (cleanRole) {
    const stripped = clean.replace(/^\[+|\]+$/g, "").trim();
    if (stripped.toLowerCase() === cleanRole.toLowerCase()) return "";
  }
  return clean;
}

/**
 * Extrai `{ agentName, taskTitle }` da submensagem protobuf `f8`
 * encontrada em `trajectory_metadata_blob.data` (ou em `raw_summary.f17`).
 */
export function extractSubagentMetaFromMetadataBlob(raw: unknown): SubagentMeta {
  const bytes = toUint8Array(raw);
  if (!bytes || bytes.length === 0) return {};
  try {
    const fields = decodeMessage(bytes);
    const f8Bytes = getBytes(fields, 8);
    if (!f8Bytes || f8Bytes.length === 0) return {};
    const f8 = decodeMessage(f8Bytes);
    const agentName = normalizeRoleTag(getString(f8, 1));
    const taskTitle = normalizeTaskTitle(getString(f8, 2), agentName);
    return {
      ...(agentName ? { agentName } : {}),
      ...(taskTitle ? { taskTitle } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Extrai `{ agentName, taskTitle }` de `conversation_summaries.raw_summary`
 * (caminho protobuf `f17.f8.f1` / `f17.f8.f2`).
 */
export function extractSubagentMetaFromRawSummary(raw: unknown): SubagentMeta {
  const bytes = toUint8Array(raw);
  if (!bytes || bytes.length === 0) return {};
  try {
    const top = decodeMessage(bytes);
    const f17Bytes = getBytes(top, 17);
    if (!f17Bytes || f17Bytes.length === 0) return {};
    return extractSubagentMetaFromMetadataBlob(f17Bytes);
  } catch {
    return {};
  }
}

/**
 * Fallback puro: vincula chamadas `invoke_subagent` do pai (`Role`, `TypeName`)
 * ao `conversationId` retornado em `exec.f2.f1`.
 */
export function extractInvokeSubagentMetaMap(
  calls: readonly InvokeSubagentCallLike[],
): Map<string, SubagentMeta> {
  const map = new Map<string, SubagentMeta>();
  for (const call of calls) {
    if (call.toolName !== "invoke_subagent" || !call.resultText) continue;
    const match = UUID_RESULT_RE.exec(call.resultText);
    const childId = match?.[1]?.trim();
    if (!childId) continue;

    let agentName = "";
    let taskTitle = "";
    if (call.argsJson) {
      try {
        const parsed = JSON.parse(call.argsJson) as Record<string, unknown>;
        if (typeof parsed.TypeName === "string") agentName = normalizeRoleTag(parsed.TypeName);
        if (typeof parsed.Role === "string") taskTitle = normalizeTaskTitle(parsed.Role, agentName, childId);
      } catch {
        // Argumentos parciais ou não-JSON são ignorados
      }
    }
    if (agentName || taskTitle) {
      map.set(childId, {
        ...(agentName ? { agentName } : {}),
        ...(taskTitle ? { taskTitle } : {}),
      });
    }
  }
  return map;
}

/**
 * Formatação canônica: `<taskTitle> [<role>]` quando `taskTitle` existe e difere do `role`;
 * caso contrário `[<role>]`, `<taskTitle>`, ou `""`.
 */
export function formatSubagentLabel(
  taskTitle?: string | null,
  role?: string | null,
  conversationId?: string | null,
): string {
  const rawRole = normalizeRoleTag(role);
  const cleanRole = isRedundantSessionLabel(rawRole, conversationId) ? "" : rawRole;
  const cleanTask = normalizeTaskTitle(taskTitle, cleanRole, conversationId);
  if (cleanTask && cleanRole) return `${cleanTask} [${cleanRole}]`;
  if (cleanTask) return cleanTask;
  if (cleanRole) return `[${cleanRole}]`;
  return "";
}

/**
 * Resolve o rótulo completo de exibição de uma sessão ou subagente,
 * priorizando `taskTitle` quando disponível e evitando placeholders ou `id — id`.
 */
export function resolveSubagentDisplayLabel(input: SubagentLabelInput): string {
  const role = normalizeRoleTag(input.agentName || input.subagentType);
  const effectiveRole = isRedundantSessionLabel(role, input.conversationId) ? "" : role;
  const explicitTask = normalizeTaskTitle(input.taskTitle, effectiveRole, input.conversationId);
  const titleAsTask = normalizeTaskTitle(input.title, effectiveRole, input.conversationId);
  const chosenTask = explicitTask || titleAsTask;

  const formatted = formatSubagentLabel(chosenTask, effectiveRole, input.conversationId);
  if (formatted) return formatted;

  const fallback = input.fallback ?? "";
  return fallback;
}

/**
 * Trunca uma string no meio (`…`) preservando o prefixo e o sufixo discriminante
 * (ex.: `Phase 1`, `Slice 01`, `Phase 3`).
 */
export function truncatePreservingSuffix(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(text.length - maxLen);
  const tailLen = Math.max(8, Math.floor((maxLen - 1) * 0.55));
  const headLen = Math.max(1, maxLen - 1 - tailLen);
  if (headLen + 1 + tailLen > text.length) return text;
  return `${text.slice(0, headLen).trimEnd()}…${text.slice(text.length - tailLen).trimStart()}`;
}

/**
 * Trunca apenas o miolo de `taskTitle` preservando seu sufixo discriminante
 * e mantendo `[<role>]` intacto sempre que houver espaço suficiente.
 */
export function truncateSubagentLabel(
  taskTitle?: string | null,
  role?: string | null,
  maxLen = 72,
  conversationId?: string | null,
): string {
  const rawRole = normalizeRoleTag(role);
  const cleanRole = isRedundantSessionLabel(rawRole, conversationId) ? "" : rawRole;
  const cleanTask = normalizeTaskTitle(taskTitle, cleanRole, conversationId);
  const full = formatSubagentLabel(cleanTask, cleanRole, conversationId);
  if (!full || full.length <= maxLen) return full;

  if (cleanTask && cleanRole) {
    const suffix = ` [${cleanRole}]`;
    const availableForTask = maxLen - suffix.length;
    if (availableForTask >= 16) {
      return `${truncatePreservingSuffix(cleanTask, availableForTask)}${suffix}`;
    }
  }
  return truncatePreservingSuffix(full, maxLen);
}
