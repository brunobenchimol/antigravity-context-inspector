import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { statDbSignature } from "../src/storage/bun-sqlite.ts";
import {
  listAllConversationsNode,
  listRecentConversationsNode,
  loadConversationLiveNode,
  loadSummaryHintsNode,
  statDbSignatureNode,
} from "../src/storage/node-sqlite.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-node-sqlite-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createConversationDb(
  dbPath: string,
  opts: { walMode?: boolean; keepWalOpen?: boolean } = {},
): Database | null {
  const db = new Database(dbPath);
  if (opts.walMode !== false) {
    db.exec("PRAGMA journal_mode = WAL;");
  }
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details TEXT, step_payload BLOB);
  `);
  db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(0, new Uint8Array([1, 2, 3]));
  db.query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)").run(
    1,
    132,
    3,
    null,
    new Uint8Array([4, 5]),
  );
  if (opts.keepWalOpen) {
    return db;
  }
  db.close();
  return null;
}

describe("node-sqlite WAL signature & snapshot isolation", () => {
  test("statDbSignatureNode matches statDbSignature and invalidates on .db or -wal changes", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "conv-1.db");

    expect(statDbSignatureNode(dbPath)).toBeNull();

    createConversationDb(dbPath);
    const sig1 = statDbSignatureNode(dbPath);
    expect(sig1).not.toBeNull();
    expect(sig1).toEqual(statDbSignature(dbPath));

    // Simula frame novo em -wal (sem alterar o arquivo .db principal)
    const walPath = `${dbPath}-wal`;
    writeFileSync(walPath, new Uint8Array([9, 8, 7, 6]));
    const futureSec = Math.floor(Date.now() / 1000) + 120;
    utimesSync(walPath, futureSec, futureSec);

    const sig2 = statDbSignatureNode(dbPath);
    expect(sig2).not.toBeNull();
    expect(sig2!.signature).not.toBe(sig1!.signature);
    expect(sig2!.fileMtimeMs).toBeGreaterThanOrEqual(sig1!.fileMtimeMs);
    expect(sig2).toEqual(statDbSignature(dbPath));
  });

  test("listAllConversationsNode lists all .db files without 25-item cap sorted by mtimeMs desc", () => {
    const dir = makeTempDir();
    const convDir = join(dir, "conversations");
    mkdirSync(convDir, { recursive: true });

    const baseSec = 1_700_000_000;
    for (let i = 0; i < 30; i++) {
      const dbPath = join(convDir, `session-${String(i).padStart(2, "0")}.db`);
      writeFileSync(dbPath, `placeholder-${i}`);
      utimesSync(dbPath, baseSec + i * 10, baseSec + i * 10);
    }

    const all = listAllConversationsNode(convDir);
    expect(all.length).toBe(30);
    expect(all[0]!.conversationId).toBe("session-29");
    expect(all[29]!.conversationId).toBe("session-00");
    expect(all[0]!.signature.length).toBeGreaterThan(0);

    const recent15 = listRecentConversationsNode(convDir, 15);
    expect(recent15.length).toBe(15);
    expect(recent15[0]!.conversationId).toBe("session-29");
    expect(recent15[14]!.conversationId).toBe("session-15");
  });

  test("loadConversationLiveNode reads WAL snapshot read-only and cleans up temp dir in finally", () => {
    const dir = makeTempDir();
    const convDir = join(dir, "conversations");
    const snapDir = join(dir, "snapshots");
    mkdirSync(convDir, { recursive: true });

    const dbPath = join(convDir, "live-wal.db");
    const openDb = createConversationDb(dbPath, { walMode: true, keepWalOpen: true })!;
    try {
      // Escreve novo turno mantendo WAL ativo sem checkpoint
      openDb.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, new Uint8Array([7, 8, 9]));
      expect(existsSync(`${dbPath}-wal`)).toBe(true);

      const loaded = loadConversationLiveNode(convDir, "live-wal", snapDir);
      expect(loaded).not.toBeNull();
      expect(loaded!.genRows.length).toBe(2);
      expect(loaded!.stepRows.length).toBe(1);
      expect(loaded!.signature).toBe(statDbSignatureNode(dbPath)!.signature);

      // Snapshot temporário deve ter sido removido pelo finally
      expect(readdirSync(snapDir)).toEqual([]);
    } finally {
      openDb.close();
    }
  });

  test("loadConversationLiveNode isolates corrupt .db per session, returns null and cleans up snapshot", () => {
    const dir = makeTempDir();
    const convDir = join(dir, "conversations");
    const snapDir = join(dir, "snapshots");
    mkdirSync(convDir, { recursive: true });

    writeFileSync(join(convDir, "corrupt.db"), "not-a-valid-sqlite-database");
    const resCorrupt = loadConversationLiveNode(convDir, "corrupt", snapDir);
    expect(resCorrupt).toBeNull();
    expect(readdirSync(snapDir)).toEqual([]);

    // Banco SQLite válido, porém sem tabelas gen_metadata/steps
    const missingTablesDb = new Database(join(convDir, "wrong-schema.db"));
    missingTablesDb.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY);");
    missingTablesDb.close();

    const resSchema = loadConversationLiveNode(convDir, "wrong-schema", snapDir);
    expect(resSchema).toBeNull();
    expect(readdirSync(snapDir)).toEqual([]);
  });

  test("loadSummaryHintsNode reads summaries via WAL snapshot and cleans up snapshot dir", () => {
    const dir = makeTempDir();
    const summariesPath = join(dir, "conversation_summaries.db");
    const snapDir = join(dir, "snapshots");

    const db = new Database(summariesPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspaces TEXT
      );
    `);
    db.query("INSERT INTO conversation_summaries (conversation_id, title, workspaces) VALUES (?, ?, ?)").run(
      "abc-123",
      "Test Session",
      "/home/user/repo",
    );
    db.close();

    const hints = loadSummaryHintsNode(summariesPath, snapDir);
    expect(hints.get("abc-123")?.title).toBe("Test Session");
    expect(readdirSync(snapDir)).toEqual([]);
  });
});
