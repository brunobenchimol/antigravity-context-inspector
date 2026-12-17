import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkspaceUris, type RawGenRow, type RawStepRow, type ReadOnlyDb } from "./driver.ts";
import { statDbSignature, type DbFileSignature } from "./wal-signature.ts";

export { statDbSignature as statDbSignatureNode, type DbFileSignature, type RawGenRow, type RawStepRow };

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
    if (!existsSync(src)) continue;
    try {
      mtimeMs = Math.max(mtimeMs, statSync(src).mtimeMs);
      copyFileSync(src, `${dstDb}${suffix}`);
    } catch {
      // Ignore if host completed a WAL checkpoint mid-copy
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
  signature: string;
}

/** Lists all `.db` conversations in `conversationsDir`, sorted newest first. */
export function listAllConversationsNode(conversationsDir: string): RecentDbEntry[] {
  if (!existsSync(conversationsDir)) return [];
  const entries: RecentDbEntry[] = [];

  for (const file of readdirSync(conversationsDir)) {
    if (!file.endsWith(".db")) continue;
    const id = file.slice(0, -3);
    const dbPath = join(conversationsDir, file);
    const sig = statDbSignature(dbPath);
    if (sig) {
      entries.push({ conversationId: id, mtimeMs: sig.fileMtimeMs, signature: sig.signature });
    }
  }

  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

export function listRecentConversationsNode(conversationsDir: string, limit = 15): RecentDbEntry[] {
  return listAllConversationsNode(conversationsDir).slice(0, Math.max(0, limit));
}

export interface LiveConversationRaw {
  genRows: RawGenRow[];
  stepRows: RawStepRow[];
  fileMtimeMs: number;
  signature: string;
  lastGenBlob?: Uint8Array;
}

export interface LoadConversationLiveOptions {
  includeLastGenBlob?: boolean;
}

/**
 * Reads a conversation strictly through an isolated WAL snapshot copy opened
 * in read-only mode, tolerating per-session errors and always cleaning up in finally.
 */
export function loadConversationLiveNode(
  conversationsDir: string,
  conversationId: string,
  snapDir = resolveSidecarSnapDir(),
  options?: LoadConversationLiveOptions,
): LiveConversationRaw | null {
  const srcDb = join(conversationsDir, `${conversationId}.db`);
  const sig = statDbSignature(srcDb);
  if (!sig) return null;

  let sessionSnapDir: string | null = null;
  let db: ReadOnlyDb | null = null;

  try {
    mkdirSync(snapDir, { recursive: true });
    sessionSnapDir = mkdtempSync(join(snapDir, "snap-"));
    const dstDb = join(sessionSnapDir, "snapshot.db");
    const snapMtimeMs = copyWalSnapshot(srcDb, dstDb);
    db = openNodeSqliteReadOnly(dstDb);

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
      fileMtimeMs: Math.max(sig.fileMtimeMs, snapMtimeMs),
      signature: sig.signature,
      ...(lastGenBlob !== undefined ? { lastGenBlob } : {}),
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on broken snapshot
    }
    if (sessionSnapDir) {
      rmSync(sessionSnapDir, { recursive: true, force: true });
    }
  }
}

/**
 * Loads only the newest non-empty `gen_metadata` blob via isolated read-only WAL snapshot.
 */
export function loadLastGenBlobNode(
  conversationsDir: string,
  conversationId: string,
  snapDir = resolveSidecarSnapDir(),
): Uint8Array | null {
  const srcDb = join(conversationsDir, `${conversationId}.db`);
  if (!statDbSignature(srcDb)) return null;

  let sessionSnapDir: string | null = null;
  let db: ReadOnlyDb | null = null;
  try {
    mkdirSync(snapDir, { recursive: true });
    sessionSnapDir = mkdtempSync(join(snapDir, "snap-g-"));
    const dstDb = join(sessionSnapDir, "snapshot.db");
    copyWalSnapshot(srcDb, dstDb);
    db = openNodeSqliteReadOnly(dstDb);

    const row = db.get<{ data: Uint8Array }>(
      "SELECT data FROM gen_metadata WHERE data IS NOT NULL AND LENGTH(data) > 0 ORDER BY idx DESC LIMIT 1",
    );
    return row?.data ?? null;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on broken snapshot
    }
    if (sessionSnapDir) {
      rmSync(sessionSnapDir, { recursive: true, force: true });
    }
  }
}

export interface SummaryHint {
  conversationId: string;
  title: string;
  workspaces: string[];
}

function parseSummaryWorkspaces(ws: unknown): string[] {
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

  let summarySnapDir: string | null = null;
  let db: ReadOnlyDb | null = null;

  try {
    mkdirSync(snapDir, { recursive: true });
    summarySnapDir = mkdtempSync(join(snapDir, "summaries-"));
    const dstDb = join(summarySnapDir, "conversation_summaries.db");
    copyWalSnapshot(summariesDbPath, dstDb);
    db = openNodeSqliteReadOnly(dstDb);

    const tables = db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    for (const { name } of tables) {
      const cols = db.all<{ name: string }>(`PRAGMA table_info("${name}")`).map((c) => c.name);
      const idCol = cols.find((c) => c === "conversation_id" || c === "id");
      const titleCol = cols.find((c) => c === "title" || c === "summary");
      const wsCol = cols.find(
        (c) => c === "workspace_uris" || c === "workspace" || c === "workspace_uri" || c === "workspaces",
      );
      if (!idCol || !titleCol) continue;

      const sql = wsCol
        ? `SELECT "${idCol}" AS id, "${titleCol}" AS title, "${wsCol}" AS ws FROM "${name}"`
        : `SELECT "${idCol}" AS id, "${titleCol}" AS title FROM "${name}"`;
      const rows = db.all<{ id: unknown; title: unknown; ws?: unknown }>(sql);
      for (const r of rows) {
        if (typeof r.id !== "string" || typeof r.title !== "string") continue;
        map.set(r.id, {
          conversationId: r.id,
          title: r.title,
          workspaces: parseSummaryWorkspaces(r.ws),
        });
      }
      if (map.size > 0) break;
    }
  } catch {
    // Fallback silencioso: UI usa ID curto da conversa
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close error on broken snapshot
    }
    if (summarySnapDir) {
      rmSync(summarySnapDir, { recursive: true, force: true });
    }
  }
  return map;
}
