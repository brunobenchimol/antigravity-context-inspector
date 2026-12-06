import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RawGenRow,
  type RawStepRow,
  type ReadOnlyDb,
  type SessionSummary,
  parseWorkspaceUris,
} from "./driver.ts";
import { statDbSignature, type DbFileSignature } from "./wal-signature.ts";

export { statDbSignature, type DbFileSignature };

function copySnapshotToTmp(dbPath: string): { snapDir: string; snapDb: string } {
  const snapDir = mkdtempSync(join(tmpdir(), "agy-ctx-cli-"));
  const snapDb = join(snapDir, "snapshot.db");

  try {
    copyFileSync(dbPath, snapDb);
    for (const suffix of ["-wal", "-shm"]) {
      const src = `${dbPath}${suffix}`;
      if (existsSync(src)) {
        try {
          copyFileSync(src, `${snapDb}${suffix}`);
        } catch {
          // Ignora se o host finalizou checkpoint durante a cópia
        }
      }
    }
    return { snapDir, snapDb };
  } catch (err) {
    rmSync(snapDir, { recursive: true, force: true });
    throw err;
  }
}

export function openBunReadOnlyDb(dbPath: string): ReadOnlyDb {
  const { snapDir, snapDb } = copySnapshotToTmp(dbPath);
  let db: Database;

  try {
    try {
      db = new Database(snapDb, { readonly: true });
    } catch {
      // Fallback apenas sobre a cópia isolada em /tmp caso o -shm precise ser reconstruído a partir do -wal
      db = new Database(snapDb);
    }
  } catch (err) {
    rmSync(snapDir, { recursive: true, force: true });
    throw err;
  }

  let closed = false;

  return {
    all<T extends object>(sql: string, params: unknown[] = []): T[] {
      return db.query(sql).all(...(params as [])) as T[];
    },
    get<T extends object>(sql: string, params: unknown[] = []): T | null {
      return (db.query(sql).get(...(params as [])) as T | null) ?? null;
    },
    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } finally {
        rmSync(snapDir, { recursive: true, force: true });
      }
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

export interface LoadConversationRawOptions {
  includeLastGenBlob?: boolean;
}

export function loadConversationRaw(
  conversationsDir: string,
  conversationId: string,
  options?: LoadConversationRawOptions,
): {
  genRows: RawGenRow[];
  stepRows: RawStepRow[];
  fileMtimeMs: number;
  lastGenBlob?: Uint8Array;
} | null {
  const dbPath = join(conversationsDir, `${conversationId}.db`);
  const sig = statDbSignature(dbPath);
  if (!sig) return null;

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
    let lastGenBlob: Uint8Array | undefined;
    if (options?.includeLastGenBlob) {
      for (let i = genRows.length - 1; i >= 0; i--) {
        const data = genRows[i]!.data;
        if (data && data.length > 0) {
          lastGenBlob = data;
          break;
        }
      }
    }
    return {
      genRows,
      stepRows,
      fileMtimeMs: sig.fileMtimeMs,
      ...(lastGenBlob !== undefined ? { lastGenBlob } : {}),
    };
  } finally {
    db.close();
  }
}

/** Carrega apenas o blob do último `gen_metadata` não vazio via snapshot read-only. */
export function loadLastGenBlob(conversationsDir: string, conversationId: string): Uint8Array | null {
  const dbPath = join(conversationsDir, `${conversationId}.db`);
  if (!statDbSignature(dbPath)) return null;

  const db = openBunReadOnlyDb(dbPath);
  try {
    const row = db.get<{ data: Uint8Array }>(
      "SELECT data FROM gen_metadata WHERE data IS NOT NULL AND LENGTH(data) > 0 ORDER BY idx DESC LIMIT 1",
    );
    return row?.data ?? null;
  } finally {
    db.close();
  }
}