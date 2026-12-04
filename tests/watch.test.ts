import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSession } from "../src/core/analyzer.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import {
  CACHE_TTL_MS,
  classifyContextZone,
  computeLiveSessionMetrics,
  formatContextZoneLabel,
} from "../src/core/live-metrics.ts";
import {
  WatchMonitor,
  formatWatchFrame,
  formatWatchRowCells,
  parseWatchArgs,
  type WatchRow,
} from "../src/cli/watch.ts";
import { loadConversationRaw, loadSessionSummaries } from "../src/storage/bun-sqlite.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-watch-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function encodeFieldBytes(fieldNum: number, bytes: number[]): number[] {
  return [...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function encodeFieldVarint(fieldNum: number, value: number): number[] {
  return [...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(value)];
}

function encodeGenMetadataBlob(opts: {
  freshInputTokens: number;
  cacheReadTokens: number;
  totalOutputTokens: number;
  contextLimitTokens: number;
  modelLabel: string;
}): Uint8Array {
  const usage = [
    ...encodeFieldVarint(2, opts.freshInputTokens),
    ...encodeFieldVarint(3, opts.totalOutputTokens),
    ...encodeFieldVarint(5, opts.cacheReadTokens),
  ];
  const ctxInner = encodeFieldVarint(4, opts.contextLimitTokens);
  const ctxOuter = encodeFieldBytes(10, ctxInner);
  const modelBytes = Array.from(new TextEncoder().encode(opts.modelLabel));
  const inner = [
    ...encodeFieldBytes(4, usage),
    ...encodeFieldBytes(9, ctxOuter),
    ...encodeFieldBytes(21, modelBytes),
  ];
  return new Uint8Array(encodeFieldBytes(1, inner));
}

function makeTurn(overrides: Partial<GenTurnTelemetry> & { genIdx: number }): GenTurnTelemetry {
  const fresh = overrides.freshInputTokens ?? 10_000;
  const cache = overrides.cacheReadTokens ?? 0;
  return {
    stepIndices: [],
    modelId: "gemini-4-hydrogen",
    modelLabel: "Gemini 4 Hydrogen",
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: 200,
    thinkingTokens: 100,
    replyTokens: 100,
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: 512_000,
    latencyMs: 500,
    ttftMs: 120,
    ...overrides,
  };
}

describe("watch CLI flags", () => {
  test("usa defaults esperados (interval=10, limit=5, maxIdle=60, once=false)", () => {
    const opts = parseWatchArgs(["watch"]);
    expect(opts.intervalSec).toBe(10);
    expect(opts.limit).toBe(5);
    expect(opts.hasExplicitLimit).toBe(false);
    expect(opts.maxIdleMin).toBe(60);
    expect(opts.workspace).toBe("");
    expect(opts.sessions).toEqual([]);
    expect(opts.once).toBe(false);
  });

  test("aceita flags combinadas e prefixos em --sessions", () => {
    const opts = parseWatchArgs([
      "watch",
      "--once",
      "--limit",
      "3",
      "--interval",
      "15",
      "--max-idle",
      "0",
      "--workspace",
      "my-app",
      "--sessions=aaa111, bbb222,aaa111",
    ]);
    expect(opts.once).toBe(true);
    expect(opts.limit).toBe(3);
    expect(opts.hasExplicitLimit).toBe(true);
    expect(opts.maxIdleMin).toBe(0);
    expect(opts.intervalSec).toBe(15);
    expect(opts.workspace).toBe("my-app");
    expect(opts.sessions).toEqual(["aaa111", "bbb222"]);
  });

  test("rejeita --max-idle negativo, não finito ou ausente", () => {
    expect(() => parseWatchArgs(["--max-idle", "-1"])).toThrow(/--max-idle/);
    expect(() => parseWatchArgs(["--max-idle", "NaN"])).toThrow(/--max-idle/);
    expect(() => parseWatchArgs(["--max-idle", "Infinity"])).toThrow(/--max-idle/);
    expect(() => parseWatchArgs(["--max-idle", "abc"])).toThrow(/--max-idle/);
    expect(() => parseWatchArgs(["--max-idle"])).toThrow(/--max-idle/);
  });

  test("rejeita --interval menor que 2, não finito ou ausente", () => {
    expect(() => parseWatchArgs(["--interval", "1"])).toThrow(/--interval/);
    expect(() => parseWatchArgs(["--interval", "0"])).toThrow(/--interval/);
    expect(() => parseWatchArgs(["--interval", "-5"])).toThrow(/--interval/);
    expect(() => parseWatchArgs(["--interval", "NaN"])).toThrow(/--interval/);
    expect(() => parseWatchArgs(["--interval", "Infinity"])).toThrow(/--interval/);
    expect(() => parseWatchArgs(["--interval", "abc"])).toThrow(/--interval/);
    expect(() => parseWatchArgs(["--interval"])).toThrow(/--interval/);
  });

  test("rejeita --limit inválido", () => {
    expect(() => parseWatchArgs(["--limit", "0"])).toThrow(/--limit/);
    expect(() => parseWatchArgs(["--limit", "1.5"])).toThrow(/--limit/);
    expect(() => parseWatchArgs(["--limit", "nope"])).toThrow(/--limit/);
  });
});

describe("watch WAL signature cache & live recalculation", () => {
  test("reaproveita cache quando .db e -wal não mudam e invalida ao alterar -wal ou summaries", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const summariesPath = join(root, "conversation_summaries.db");
    const sessionId = "aaaa1111-2222-3333-4444-555566667777";
    const convDbPath = join(convDir, `${sessionId}.db`);

    const sumDb = new Database(summariesPath, { create: true });
    sumDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
      INSERT INTO conversation_summaries VALUES (
        '${sessionId}',
        'Initial Title',
        2,
        '2026-12-04T14:00:00.000Z',
        '["file:///home/dev/project-alpha"]',
        ''
      );
    `);
    sumDb.close();

    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(convDir, { recursive: true });

    const convDb = new Database(convDbPath, { create: true });
    convDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);
    `);
    convDb
      .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
      .run(
        0,
        encodeGenMetadataBlob({
          freshInputTokens: 40_000,
          cacheReadTokens: 0,
          totalOutputTokens: 300,
          contextLimitTokens: 512_000,
          modelLabel: "Gemini 4 Hydrogen",
        }),
      );

    let summaryCalls = 0;
    let convCalls = 0;
    const monitor = new WatchMonitor(
      summariesPath,
      convDir,
      parseWatchArgs(["--sessions", "aaaa1111"]),
      {
        loadSessionSummaries(path) {
          summaryCalls += 1;
          return loadSessionSummaries(path);
        },
        loadConversationRaw(dir, id) {
          convCalls += 1;
          return loadConversationRaw(dir, id);
        },
      },
    );

    // Tick 1: cold cache -> carrega summaries e conversa
    const row1List = monitor.poll();
    expect(row1List.length).toBe(1);
    const row1 = row1List[0]!;
    expect(row1.title).toBe("Initial Title");
    expect(row1.metrics.turnCount).toBe(1);
    expect(row1.metrics.currentContextTokens).toBe(40_000);
    expect(summaryCalls).toBe(1);
    expect(convCalls).toBe(1);

    const baseActivityMs = row1.metrics.lastActivityMs;

    // Tick 2: sem alterações no disco -> 0 leituras extras, apenas recalcula TTL e Idle em memória
    const t2 = baseActivityMs + 45_000;
    const row2 = monitor.poll(t2)[0]!;
    expect(summaryCalls).toBe(1);
    expect(convCalls).toBe(1);
    expect(monitor.getStats().sessionCacheHits).toBe(1);
    expect(row2.metrics.ttlRemainingMs).toBe(CACHE_TTL_MS - 45_000);
    expect(row2.metrics.idleMs).toBe(45_000);

    // Tick 3: grava novo turno mantendo no -wal (sem checkpoint) e avança mtime do -wal
    convDb
      .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
      .run(
        1,
        encodeGenMetadataBlob({
          freshInputTokens: 10_000,
          cacheReadTokens: 40_000,
          totalOutputTokens: 200,
          contextLimitTokens: 512_000,
          modelLabel: "Gemini 4 Hydrogen",
        }),
      );
    const futureSec = Math.floor((baseActivityMs + 60_000) / 1000);
    try {
      utimesSync(`${convDbPath}-wal`, futureSec, futureSec);
    } catch {
      utimesSync(convDbPath, futureSec, futureSec);
    }

    try {
      const row3 = monitor.poll(baseActivityMs + 65_000)[0]!;
      expect(summaryCalls).toBe(1);
      expect(convCalls).toBe(2);
      expect(row3.metrics.turnCount).toBe(2);
      expect(row3.metrics.currentContextTokens).toBe(50_000);
      expect(row3.metrics.lastTurnCacheHitRatio).toBeCloseTo(0.8, 3);

      // Tick 4: apenas summaries.db muda (título atualizado), .db/-wal da conversa não muda -> só recarrega summaries
      const sumDb2 = new Database(summariesPath);
      sumDb2.exec(`UPDATE conversation_summaries SET title = 'Updated Title' WHERE conversation_id = '${sessionId}'`);
      sumDb2.close();
      const sumSec = Math.floor((Date.now() + 5_000) / 1000);
      utimesSync(summariesPath, sumSec, sumSec);

      const row4 = monitor.poll(baseActivityMs + 70_000)[0]!;
      expect(summaryCalls).toBe(2);
      expect(convCalls).toBe(2);
      expect(row4.title).toBe("Updated Title");
    } finally {
      convDb.close();
    }
  });
});

describe("watch formatting & zone alignment", () => {
  test("classifica todas as zonas e formata linhas e cabeçalho compacto", () => {
    expect(formatContextZoneLabel(classifyContextZone(100_000))).toBe("HEALTHY");
    expect(formatContextZoneLabel(classifyContextZone(160_000))).toBe("NEAR 200K");
    expect(formatContextZoneLabel(classifyContextZone(220_000))).toBe("LONG-CTX >=200k");
    expect(formatContextZoneLabel(classifyContextZone(310_000))).toBe("EVICTION >=300k");

    const nowMs = 1_700_000_000_000;
    const analysis = analyzeSession(
      {
        conversationId: "12345678-aaaa-bbbb-cccc-ddddeeeeffff",
        title: "Refactor watch pipeline",
        lastModifiedTime: new Date(nowMs - 45_000).toISOString(),
      },
      [
        makeTurn({ genIdx: 0, freshInputTokens: 100_000, cacheReadTokens: 0 }),
        makeTurn({ genIdx: 1, freshInputTokens: 20_000, cacheReadTokens: 200_000 }),
      ],
      [],
    );

    const rowActive: WatchRow = {
      conversationId: analysis.conversationId,
      title: analysis.title,
      metrics: computeLiveSessionMetrics({
        analysis,
        contextLimit: 512_000,
        lastActivityMs: nowMs - 45_000,
        nowMs,
      }),
    };

    const rowExpired: WatchRow = {
      conversationId: "deadbeef-0000-1111-2222-333344445555",
      title: "Old eviction session",
      metrics: computeLiveSessionMetrics({
        analysis: analyzeSession(
          {
            conversationId: "deadbeef-0000-1111-2222-333344445555",
            title: "Old eviction session",
            lastModifiedTime: new Date(nowMs - 400_000).toISOString(),
          },
          [makeTurn({ genIdx: 0, freshInputTokens: 320_000, cacheReadTokens: 0 })],
          [],
        ),
        contextLimit: 512_000,
        lastActivityMs: nowMs - 400_000,
        nowMs,
      }),
    };

    const activeCells = formatWatchRowCells(rowActive);
    expect(activeCells[0]).toBe("12345678");
    expect(activeCells[3]).toContain("43.0%");
    expect(activeCells[3]).toContain("LONG-CTX >=200k");
    expect(activeCells[4]).toBe("04:15");
    expect(activeCells[5]).toBe("62.5% / 90.9%");
    expect(activeCells[6]).toBe("2");
    expect(activeCells[7]).toBe("45s");

    const expiredCells = formatWatchRowCells(rowExpired);
    expect(expiredCells[3]).toContain("EVICTION >=300k");
    expect(expiredCells[4]).toBe("EXPIRED");
    expect(expiredCells[7]).toBe("6m40s");

    const mediumRow: WatchRow = {
      ...rowActive,
      metrics: {
        ...rowActive.metrics,
        activeModel: "Gemini 4 Hydrogen (Medium)",
      },
    };
    expect(formatWatchRowCells(mediumRow)[2]).toBe("Gemini 4 Hydrogen (Medium)");

    const frame = formatWatchFrame(
      [rowActive, rowExpired],
      parseWatchArgs(["--interval", "15", "--limit", "3", "--workspace", "inspector", "--once"]),
      nowMs,
    );
    expect(frame).toContain("interval: 15s");
    expect(frame).toContain("limit: 3");
    expect(frame).toContain("max-idle: 60m");
    expect(frame).toContain("ws: inspector");
    expect(frame).toContain("Ctrl+C to exit");
    expect(frame).toContain("ID");
    expect(frame).toContain("Context (% + Zone)");
    expect(frame).toContain("Cache (Global/Last)");
    expect(frame).not.toContain("\x1b[2J");

    const emptyMaxIdleFrame = formatWatchFrame(
      [],
      parseWatchArgs(["--max-idle", "30", "--once"]),
      nowMs,
    );
    expect(emptyMaxIdleFrame).toContain("max-idle: 30m");
    expect(emptyMaxIdleFrame).toContain("--max-idle 0");

    const offFrame = formatWatchFrame([], parseWatchArgs(["--max-idle", "0", "--once"]), nowMs);
    expect(offFrame).toContain("max-idle: off");
  });

  test("oculta sessões acima de --max-idle e preserva quando --sessions é passado", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const summariesPath = join(root, "conversation_summaries.db");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(convDir, { recursive: true });

    const sessionId = "bbbb1111-2222-3333-4444-555566667777";
    const sumDb = new Database(summariesPath, { create: true });
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
      INSERT INTO conversation_summaries VALUES (
        '${sessionId}',
        'Stale Session',
        1,
        '2026-12-04T12:00:00.000Z',
        '["file:///home/dev/demo"]',
        ''
      );
    `);
    sumDb.close();

    const convDbPath = join(convDir, `${sessionId}.db`);
    const convDb = new Database(convDbPath, { create: true });
    convDb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);
    `);
    convDb
      .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
      .run(
        0,
        encodeGenMetadataBlob({
          freshInputTokens: 20_000,
          cacheReadTokens: 0,
          totalOutputTokens: 100,
          contextLimitTokens: 512_000,
          modelLabel: "Gemini 4 Hydrogen (Medium)",
        }),
      );
    convDb.close();

    const staleTimeMs = 1_700_000_000_000;
    const staleSec = Math.floor(staleTimeMs / 1000);
    utimesSync(convDbPath, staleSec, staleSec);

    const monitorDefault = new WatchMonitor(
      summariesPath,
      convDir,
      parseWatchArgs(["--max-idle", "60"]),
    );
    const nowMs = staleTimeMs + 90 * 60_000;
    expect(monitorDefault.poll(nowMs)).toEqual([]);

    const monitorZero = new WatchMonitor(
      summariesPath,
      convDir,
      parseWatchArgs(["--max-idle", "0"]),
    );
    expect(monitorZero.poll(nowMs).length).toBe(1);

    const monitorPinned = new WatchMonitor(
      summariesPath,
      convDir,
      parseWatchArgs(["--max-idle", "60", "--sessions", "bbbb1111"]),
    );
    const pinnedRows = monitorPinned.poll(nowMs);
    expect(pinnedRows.length).toBe(1);
    expect(pinnedRows[0]!.metrics.activeModel).toBe("Gemini 4 Hydrogen (Medium)");
  });

  test("executa CLI watch --once --data-dir com exit code 0 e sem limpar tela", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const summariesPath = join(root, "conversation_summaries.db");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(convDir, { recursive: true });

    const sumDb = new Database(summariesPath, { create: true });
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
      INSERT INTO conversation_summaries VALUES (
        'cafebabe-1111-2222-3333-444455556666',
        'CLI Once Smoke',
        1,
        '2026-12-04T14:00:00.000Z',
        '["file:///home/dev/demo"]',
        ''
      );
    `);
    sumDb.close();

    const convDb = new Database(join(convDir, "cafebabe-1111-2222-3333-444455556666.db"), {
      create: true,
    });
    convDb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);
    `);
    convDb
      .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
      .run(
        0,
        encodeGenMetadataBlob({
          freshInputTokens: 25_000,
          cacheReadTokens: 0,
          totalOutputTokens: 150,
          contextLimitTokens: 512_000,
          modelLabel: "Gemini 4 Hydrogen",
        }),
      );
    convDb.close();

    const proc = Bun.spawnSync(
      ["bun", "run", "src/cli/index.ts", "watch", "--once", "--data-dir", root],
      { stdout: "pipe", stderr: "pipe" },
    );
    const stdout = new TextDecoder().decode(proc.stdout);
    expect(proc.exitCode).toBe(0);
    expect(stdout).not.toContain("\x1b[2J");
    expect(stdout).toContain("cafebabe");
    expect(stdout).toContain("CLI Once Smoke");
    expect(stdout).toContain("HEALTHY");
  });
});
