export interface ReadOnlyDb {
  all<T extends object>(sql: string, params?: unknown[]): T[];
  get<T extends object>(sql: string, params?: unknown[]): T | null;
  close(): void;
}

export interface SessionSummary {
  conversationId: string;
  title: string;
  stepCount: number;
  lastModifiedTime: string;
  workspaceUris: string[];
  parentConversationId: string;
  agentName?: string;
}

export interface RawGenRow {
  idx: number;
  data: Uint8Array;
}

export interface RawStepRow {
  idx: number;
  step_type: number;
  status: number;
  has_error: number;
  step_payload: Uint8Array | null;
}

export function normalizeUri(uri: string): string {
  try {
    return decodeURIComponent(uri).replace(/^file:\/\/\//i, "");
  } catch {
    return uri;
  }
}

export function parseWorkspaceUris(raw: string): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string").map(normalizeUri);
    }
  } catch {
    // Fallback para string simples
  }
  return [normalizeUri(raw)];
}

export interface SummaryHint {
  conversationId: string;
  title: string;
  workspaces: string[];
  parentConversationId?: string;
  agentName?: string;
  lastModifiedTime?: string;
  stepCount?: number;
}

export interface SummaryColumnMap {
  idCol: string;
  titleCol: string;
  wsCol?: string;
  parentCol?: string;
  agentCol?: string;
  mtimeCol?: string;
  stepCountCol?: string;
}

export interface RawSummaryRow {
  id: unknown;
  title: unknown;
  ws?: unknown;
  parentId?: unknown;
  agentName?: unknown;
  mtime?: unknown;
  stepCount?: unknown;
}

export function parseSummaryWorkspaces(ws: unknown): string[] {
  if (typeof ws !== "string") return [];
  const trimmed = ws.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) return parseWorkspaceUris(trimmed);
  return trimmed
    .split(/[,\n]/)
    .map((w) => w.trim())
    .filter(Boolean)
    .flatMap((w) => parseWorkspaceUris(w));
}

export function loadParentLinksMap(db: ReadOnlyDb): Map<string, string> {
  const parentMap = new Map<string, string>();
  try {
    const pRows = db.all<{ conversation_id: string; parent_id: string }>(
      "SELECT conversation_id, parent_id FROM conversation_parents",
    );
    for (const r of pRows) {
      if (typeof r.conversation_id === "string" && typeof r.parent_id === "string") {
        parentMap.set(r.conversation_id, r.parent_id);
      }
    }
  } catch {
    // Tabela opcional em versões mais antigas
  }
  return parentMap;
}

export function detectSummaryColumns(db: ReadOnlyDb, tableName: string): SummaryColumnMap | null {
  const cols = db.all<{ name: string }>(`PRAGMA table_info("${tableName}")`).map((c) => c.name);
  const idCol = cols.find((c) => c === "conversation_id" || c === "id");
  const titleCol = cols.find((c) => c === "title" || c === "summary");
  if (!idCol || !titleCol) return null;
  return {
    idCol,
    titleCol,
    wsCol: cols.find((c) => c === "workspace_uris" || c === "workspace" || c === "workspace_uri" || c === "workspaces"),
    parentCol: cols.find((c) => c === "parent_conversation_id" || c === "parent_id"),
    agentCol: cols.find((c) => c === "agent_name"),
    mtimeCol: cols.find((c) => c === "last_modified_time"),
    stepCountCol: cols.find((c) => c === "step_count"),
  };
}

export function buildSummarySelectExpr(c: SummaryColumnMap): string {
  const parts = [`"${c.idCol}" AS id`, `"${c.titleCol}" AS title`];
  if (c.wsCol) parts.push(`"${c.wsCol}" AS ws`);
  if (c.parentCol) parts.push(`"${c.parentCol}" AS parentId`);
  if (c.agentCol) parts.push(`"${c.agentCol}" AS agentName`);
  if (c.mtimeCol) parts.push(`"${c.mtimeCol}" AS mtime`);
  if (c.stepCountCol) parts.push(`"${c.stepCountCol}" AS stepCount`);
  return parts.join(", ");
}

export function toChildSessionSummary(r: RawSummaryRow, fallbackParentId: string): SessionSummary | null {
  if (typeof r.id !== "string") return null;
  const agentName = typeof r.agentName === "string" && r.agentName ? r.agentName : undefined;
  return {
    conversationId: r.id,
    title: typeof r.title === "string" && r.title ? r.title : "(sem título)",
    stepCount: typeof r.stepCount === "number" ? r.stepCount : 0,
    lastModifiedTime: typeof r.mtime === "string" ? r.mtime : "",
    workspaceUris: parseSummaryWorkspaces(r.ws),
    parentConversationId: typeof r.parentId === "string" && r.parentId ? r.parentId : fallbackParentId,
    ...(agentName ? { agentName } : {}),
  };
}