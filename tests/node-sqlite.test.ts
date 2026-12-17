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
import { parseToolStep } from "../src/core/steps.ts";
import { loadConversationRaw, statDbSignature } from "../src/storage/bun-sqlite.ts";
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

    const summariesUrisPath = join(dir, "conversation_summaries_uris.db");
    const db2 = new Database(summariesUrisPath);
    db2.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_uris TEXT
      );
    `);
    db2.query("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)").run(
      "def-456",
      "URI Session",
      JSON.stringify(["file:///C:/Repo/Alpha"]),
    );
    db2.close();

    const hints2 = loadSummaryHintsNode(summariesUrisPath, snapDir);
    expect(hints2.get("def-456")?.workspaces).toEqual(["C:/Repo/Alpha"]);
    expect(readdirSync(snapDir)).toEqual([]);
  });

  test("loadConversationLiveNode tem paridade com loadConversationRaw em status, error_details e parseToolStep", () => {
    const dir = makeTempDir();
    const convDir = join(dir, "conversations");
    const snapDir = join(dir, "snapshots");
    mkdirSync(convDir, { recursive: true });

    const enc = new TextEncoder();
    const varint = (v: number): number[] => {
      const out: number[] = [];
      let n = v >>> 0;
      while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; }
      out.push(n);
      return out;
    };
    const fBytes = (f: number, b: number[]): number[] => [...varint((f << 3) | 2), ...varint(b.length), ...b];
    const fStr = (f: number, s: string): number[] => fBytes(f, [...enc.encode(s)]);
    const stepPayload = (tool: string, args: Record<string, unknown>, outText: string): Uint8Array => {
      const call = [...fStr(1, "c1"), ...fStr(2, tool), ...fStr(3, JSON.stringify(args))];
      const meta = fBytes(4, call);
      const exec = fBytes(2, fStr(1, outText));
      return new Uint8Array([...fBytes(5, meta), ...fBytes(140, exec)]);
    };

    const dbPath = join(convDir, "parity-1.db");
    const db = new Database(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details TEXT, step_payload BLOB);
    `);
    db.query("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)").run(new Uint8Array([0x08, 0x01]));
    db.query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      1, 132, 3, null, stepPayload("run_command", { CommandLine: "bun test" }, "Command exited with code 2."),
    );
    db.query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      2, 132, 7, "disk full", stepPayload("write_file", { Path: "/repo/a.ts" }, ""),
    );
    db.close();

    const bunRaw = loadConversationRaw(convDir, "parity-1", { includeLastGenBlob: true })!;
    const nodeRaw = loadConversationLiveNode(convDir, "parity-1", snapDir, { includeLastGenBlob: true })!;

    expect(nodeRaw.stepRows.length).toBe(bunRaw.stepRows.length);
    const bunSteps = bunRaw.stepRows.map((r) => parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload));
    const nodeSteps = nodeRaw.stepRows.map((r) => parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload));
    expect(nodeSteps).toEqual(bunSteps);
    expect(nodeSteps[0]?.commandLine).toBe("bun test");
    expect(nodeSteps[0]?.isError).toBe(true);
    expect(nodeSteps[1]?.targetPath).toBe("/repo/a.ts");
    expect(nodeSteps[1]?.isError).toBe(true);
  });
});
