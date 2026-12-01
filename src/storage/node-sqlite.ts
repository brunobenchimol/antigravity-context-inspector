import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadOnlyDb } from "./driver.ts";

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

interface NodeDatabaseSync {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeDatabaseSync;
}

const require = createRequire(import.meta.url);

function loadNodeSqlite(): NodeSqliteModule {
  return require("node:sqlite") as NodeSqliteModule;
}

export function resolveSidecarSnapDir(): string {
  const base = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || join(tmpdir(), "agy-ctx-sidecar");
  const snapDir = join(base, "snapshots");
  mkdirSync(snapDir, { recursive: true });
  return snapDir;
}

export function resolveAntigravityDataDir(): string {
  if (process.env.AG_DATA_DIR && existsSync(process.env.AG_DATA_DIR)) {
    return process.env.AG_DATA_DIR;
  }
  return join(homedir(), ".gemini", "antigravity");
}

function copyWalSnapshot(srcDb: string, dstDb: string): number {
  for (const suffix of ["", "-wal", "-shm"]) {
    const dst = `${dstDb}${suffix}`;
    if (existsSync(dst)) rmSync(dst, { force: true });
  }

  let mtimeMs = statSync(srcDb).mtimeMs;
  copyFileSync(srcDb, dstDb);
  for (const suffix of ["-wal", "-shm"]) {
    const src = `${srcDb}${suffix}`;
    if (existsSync(src)) {
      mtimeMs = Math.max(mtimeMs, statSync(src).mtimeMs);
      copyFileSync(src, `${dstDb}${suffix}`);
    }
  }
  return mtimeMs;
}

export function openNodeSqliteReadOnly(dbPath: string): ReadOnlyDb {
  const { DatabaseSync } = loadNodeSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true });
  return {
    all<T extends object>(sql: string, params: unknown[] = []): T[] {
      return db.prepare(sql).all(...params) as T[];
    },
    get<T extends object>(sql: string, params: unknown[] = []): T | null {
      return (db.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    close(): void {
      db.close();
    },
  };
}

export interface RecentDbEntry {
  conversationId: string;
  mtimeMs: number;
}

export function listRecentConversationsNode(conversationsDir: string, limit = 15): RecentDbEntry[] {
  if (!existsSync(conversationsDir)) return [];
  const entries: RecentDbEntry[] = [];

  for (const file of readdirSync(conversationsDir)) {
    if (!file.endsWith(".db")) continue;
    const id = file.slice(0, -3);
    const dbPath = join(conversationsDir, file);
    const walPath = `${dbPath}-wal`;
    try {
      let mtimeMs = statSync(dbPath).mtimeMs;
      if (existsSync(walPath)) {
        mtimeMs = Math.max(mtimeMs, statSync(walPath).mtimeMs);
      }
      entries.push({ conversationId: id, mtimeMs });
    } catch {
      // Ignora arquivo transitório
    }
  }

  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

export function loadConversationLiveNode(
  conversationsDir: string,
  conversationId: string,
  snapDir = resolveSidecarSnapDir(),
): { genRows: RawGenRow[]; stepRows: RawStepRow[]; fileMtimeMs: number } | null {
  const srcDb = join(conversationsDir, `${conversationId}.db`);
  if (!existsSync(srcDb)) return null;

  const dstDb = join(snapDir, `${conversationId}.db`);
  const fileMtimeMs = copyWalSnapshot(srcDb, dstDb);
  const db = openNodeSqliteReadOnly(dstDb);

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
    return { genRows, stepRows, fileMtimeMs };
  } finally {
    db.close();
  }
}

export interface SummaryHint {
  conversationId: string;
  title: string;
  workspaces: string[];
}

/**
 * Leitura defensiva de metadados em conversation_summaries.db via snapshot WAL.
 * Não falha caso o schema interno do resumo mude entre versões do Antigravity.
 */
export function loadSummaryHintsNode(
  summariesDbPath: string,
  snapDir = resolveSidecarSnapDir(),
): Map<string, SummaryHint> {
  const map = new Map<string, SummaryHint>();
  if (!existsSync(summariesDbPath)) return map;

  const dstDb = join(snapDir, "conversation_summaries.db");
  try {
    copyWalSnapshot(summariesDbPath, dstDb);
    const db = openNodeSqliteReadOnly(dstDb);
    try {
      const tables = db.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
      );
      for (const { name } of tables) {
        const cols = db.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((c) => c.name);
        const idCol = cols.find((c) => c === "conversation_id" || c === "id");
        const titleCol = cols.find((c) => c === "title" || c === "summary");
        const wsCol = cols.find((c) => c === "workspace" || c === "workspace_uri" || c === "workspaces");
        if (!idCol || !titleCol) continue;

        const sql = wsCol
          ? `SELECT "${idCol}" AS id, "${titleCol}" AS title, "${wsCol}" AS ws FROM "${name}"`
          : `SELECT "${idCol}" AS id, "${titleCol}" AS title FROM "${name}"`;
        const rows = db.all<{ id: unknown; title: unknown; ws?: unknown }>(sql);
        for (const r of rows) {
          if (typeof r.id !== "string" || typeof r.title !== "string") continue;
          const workspaces =
            typeof r.ws === "string" && r.ws.trim()
              ? r.ws.split(/[,\n]/).map((w) => w.trim()).filter(Boolean)
              : [];
          map.set(r.id, { conversationId: r.id, title: r.title, workspaces });
        }
        if (map.size > 0) break;
      }
    } finally {
      db.close();
    }
  } catch {
    // Fallback silencioso: UI usa ID curto da conversa
  }
  return map;
}