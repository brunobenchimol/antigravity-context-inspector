import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  type RawGenRow,
  type RawStepRow,
  type ReadOnlyDb,
  type SessionSummary,
  parseWorkspaceUris,
} from "./driver.ts";

export function openBunReadOnlyDb(dbPath: string): ReadOnlyDb {
  const uri = `file:${dbPath}?mode=ro&immutable=1`;
  let db: Database;
  try {
    db = new Database(uri, { readonly: true });
  } catch {
    db = new Database(dbPath, { readonly: true });
  }

return {
    all<T extends object>(sql: string, params: unknown[] = []): T[] {
      return db.query(sql).all(...(params as [])) as T[];
    },
    get<T extends object>(sql: string, params: unknown[] = []): T | null {
      return (db.query(sql).get(...(params as [])) as T | null) ?? null;
    },
    close(): void {
      db.close();
    },
  };
}

export function loadSessionSummaries(summariesDbPath: string): {
  sessions: SessionSummary[];
  childrenByParent: Map<string, string[]>;
} {
  const db = openBunReadOnlyDb(summariesDbPath);
  try {
    const rows = db.all<{
      conversation_id: string;
      title: string;
      step_count: number;
      last_modified_time: string;
      workspace_uris: string;
      parent_conversation_id: string;
    }>(`
      SELECT conversation_id, title, step_count, last_modified_time, workspace_uris, parent_conversation_id
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
    `);

    const parentMap = new Map<string, string>();
    const childrenByParent = new Map<string, string[]>();
    try {
      const pRows = db.all<{ conversation_id: string; parent_id: string }>(
        "SELECT conversation_id, parent_id FROM conversation_parents",
      );
      for (const r of pRows) {
        parentMap.set(r.conversation_id, r.parent_id);
        const list = childrenByParent.get(r.parent_id) ?? [];
        list.push(r.conversation_id);
        childrenByParent.set(r.parent_id, list);
      }
    } catch {
      // Tabela opcional em versões mais antigas
    }

    const sessions: SessionSummary[] = rows.map((r) => ({
      conversationId: r.conversation_id,
      title: r.title || "(sem título)",
      stepCount: r.step_count,
      lastModifiedTime: r.last_modified_time,
      workspaceUris: parseWorkspaceUris(r.workspace_uris),
      parentConversationId: r.parent_conversation_id || parentMap.get(r.conversation_id) || "",
    }));

    return { sessions, childrenByParent };
  } finally {
    db.close();
  }
}

export function loadConversationRaw(
  conversationsDir: string,
  conversationId: string,
): { genRows: RawGenRow[]; stepRows: RawStepRow[] } | null {
  const dbPath = join(conversationsDir, `${conversationId}.db`);
  if (!existsSync(dbPath)) return null;

  const db = openBunReadOnlyDb(dbPath);
  try {
    const genRows = db.all<RawGenRow>(
      "SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC",
    );
    const stepRows = db.all<RawStepRow>(`
      SELECT idx, step_type, status,
             CASE WHEN error_details IS NOT NULL AND LENGTH(error_details) > 0 THEN 1 ELSE 0 END AS has_error,
             step_payload
      FROM steps
      ORDER BY idx ASC
    `);
    return { genRows, stepRows };
  } finally {
    db.close();
  }
}