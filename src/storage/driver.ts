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