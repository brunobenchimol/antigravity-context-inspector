import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { SidecarService } from "../src/sidecar/cache.ts";
import {
  listAllConversationsNode,
  listRecentConversationsNode,
  loadConversationLiveNode,
  loadSummaryHintsNode,
  statDbSignatureNode,
} from "../src/storage/node-sqlite.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-sidecar-cache-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
  modelLabel: string;
  contextLimitTokens?: number;
  stepIndices: number[];
}): Uint8Array {
  const usage = [
    ...encodeFieldVarint(2, opts.freshInputTokens),
    ...encodeFieldVarint(3, 120),
    ...encodeFieldVarint(5, opts.cacheReadTokens),
  ];
  const ctxInner = opts.contextLimitTokens
    ? encodeFieldVarint(4, opts.contextLimitTokens)
    : [];
  const ctxOuter = ctxInner.length > 0 ? encodeFieldBytes(10, ctxInner) : [];
  const inner = [
    ...encodeFieldBytes(4, usage),
    ...(ctxOuter.length > 0 ? encodeFieldBytes(9, ctxOuter) : []),
    ...encodeFieldBytes(21, Array.from(new TextEncoder().encode(opts.modelLabel))),
  ];
  const packedSteps = opts.stepIndices.flatMap((idx) => encodeVarint(idx));
  return new Uint8Array([...encodeFieldBytes(1, inner), ...encodeFieldBytes(2, packedSteps)]);
}

function encodeTimestampMsg(ms: number): number[] {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return [...encodeFieldVarint(1, seconds), ...encodeFieldVarint(2, nanos)];
}

function encodeStepPayload(toolName: string, createdAtMs: number, completedAtMs: number): Uint8Array {
  const call = [
    ...encodeFieldBytes(1, Array.from(new TextEncoder().encode("call-1"))),
    ...encodeFieldBytes(2, Array.from(new TextEncoder().encode(toolName))),
    ...encodeFieldBytes(3, Array.from(new TextEncoder().encode('{"Path":"src/app.ts"}'))),
  ];
  const meta = [
    ...encodeFieldBytes(1, encodeTimestampMsg(createdAtMs)),
    ...encodeFieldBytes(4, call),
    ...encodeFieldBytes(8, encodeTimestampMsg(completedAtMs)),
  ];
  return new Uint8Array(encodeFieldBytes(5, meta));
}

function createSessionDb(
  dbPath: string,
  turns: Array<{
    fresh: number;
    cache: number;
    model: string;
    tsMs: number;
    contextLimitTokens?: number;
  }>,
  opts: { keepOpen?: boolean; mtimeMs?: number } = {},
): Database | null {
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details TEXT, step_payload BLOB);
  `);
  const insertGen = db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
  const insertStep = db.query(
    "INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)",
  );

  turns.forEach((t, i) => {
    const stepIdx = i * 2 + 1;
    insertStep.run(stepIdx, 132, 3, null, encodeStepPayload("read_file", t.tsMs - 200, t.tsMs));
    insertGen.run(
      i,
      encodeGenMetadataBlob({
        freshInputTokens: t.fresh,
        cacheReadTokens: t.cache,
        modelLabel: t.model,
        contextLimitTokens: t.contextLimitTokens,
        stepIndices: [stepIdx],
      }),
    );
  });

  if (opts.keepOpen) return db;
  db.close();
  if (opts.mtimeMs !== undefined) {
    const sec = Math.floor(opts.mtimeMs / 1000);
    utimesSync(dbPath, sec, sec);
  }
  return null;
}

function createSummariesDb(
  summariesPath: string,
  rows: Array<{ id: string; title: string; workspace: string }>,
): void {
  const db = new Database(summariesPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspaces TEXT
    );
  `);
  const ins = db.query(
    "INSERT INTO conversation_summaries (conversation_id, title, workspaces) VALUES (?, ?, ?)",
  );
  for (const r of rows) {
    ins.run(r.id, r.title, r.workspace);
  }
  db.close();
}

describe("SidecarService WAL cache, activeSessions & ttl-curve", () => {
  test("reuses WAL signature cache on polls, updates TTL in memory, and filters activeSessions <= 60m up to 5", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    const summaryRows: Array<{ id: string; title: string; workspace: string }> = [];

    // 6 active sessions (1m to 6m idle) -> should cap at 5 newest
    for (let i = 1; i <= 6; i++) {
      const id = `active-${i}`;
      const ts = nowMs - i * 60_000;
      createSessionDb(
        join(convDir, `${id}.db`),
        [{ fresh: 20_000 * i, cache: 80_000, model: "Gemini 4 Hydrogen", tsMs: ts, contextLimitTokens: DEFAULT_CONTEXT_LIMIT }],
        { mtimeMs: ts },
      );
      summaryRows.push({ id, title: `Active ${i}`, workspace: "/repo/alpha" });
    }

    // 1 stale session (75m idle) -> excluded from activeSessions
    const staleTs = nowMs - 75 * 60_000;
    createSessionDb(
      join(convDir, "stale-1.db"),
      [{ fresh: 50_000, cache: 100_000, model: "Gemini 4 Hydrogen", tsMs: staleTs }],
      { mtimeMs: staleTs },
    );
    summaryRows.push({ id: "stale-1", title: "Stale Session", workspace: "/repo/alpha" });
    createSummariesDb(summariesPath, summaryRows);

    let allScanCalls = 0;
    let liveReads = 0;
    let summaryReads = 0;

    const service = new SidecarService(convDir, summariesPath, snapDir, {
      statDbSignature: statDbSignatureNode,
      listRecentConversations: listRecentConversationsNode,
      listAllConversations: (d) => {
        allScanCalls += 1;
        return listAllConversationsNode(d);
      },
      loadConversationLive: (d, id, s) => {
        liveReads += 1;
        return loadConversationLiveNode(d, id, s);
      },
      loadSummaryHints: (p, s) => {
        summaryReads += 1;
        return loadSummaryHintsNode(p, s);
      },
    });

    const s1 = service.getState({}, nowMs);
    expect(allScanCalls).toBe(0);
    expect(summaryReads).toBe(1);
    expect(liveReads).toBe(6); // stale-1 skipped without reading SQLite
    expect(s1.activeSessions.length).toBe(5);
    expect(s1.activeSessions.map((a) => a.conversationId)).toEqual([
      "active-1",
      "active-2",
      "active-3",
      "active-4",
      "active-5",
    ]);

    const top = s1.activeSessions[0]!;
    expect(top.title).toBe("Active 1");
    expect(top.modelLabel).toBe("Gemini 4 Hydrogen");
    expect(top.currentContextTokens).toBe(100_000);
    expect(top.contextLimit).toBe(1_000_000);
    expect(top.zone).toBe("SAUDAVEL");
    expect(top.turnCount).toBe(1);
    expect(top.cacheHitRatio).toBeCloseTo(0.8, 5);
    expect(top.lastTurnCacheRatio).toBeCloseTo(0.8, 5);
    expect(top.ttlRemainingMs).toBeGreaterThan(0);

    // Second poll 30s later: 0 extra I/O, TTL counts down in memory
    const s2 = service.getState({}, nowMs + 30_000);
    expect(allScanCalls).toBe(0);
    expect(summaryReads).toBe(1);
    expect(liveReads).toBe(6);
    expect(service.getStats().sessionCacheHits).toBeGreaterThanOrEqual(6);
    expect(service.getStats().summariesCacheHits).toBe(1);
    expect(s2.activeSessions[0]!.ttlRemainingMs).toBe(top.ttlRemainingMs - 30_000);
    expect(readdirSync(snapDir)).toEqual([]);
  });

  test("invalidates cache only for DBs whose .db or -wal changed", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    const openDb = createSessionDb(
      join(convDir, "live-wal.db"),
      [{ fresh: 30_000, cache: 0, model: "Gemini 4 Hydrogen", tsMs: nowMs - 20_000 }],
      { keepOpen: true },
    )!;
    createSessionDb(
      join(convDir, "other.db"),
      [{ fresh: 10_000, cache: 40_000, model: "Gemini 3.8 Neon", tsMs: nowMs - 40_000 }],
      { mtimeMs: nowMs - 40_000 },
    );
    createSummariesDb(summariesPath, [
      { id: "live-wal", title: "Live WAL", workspace: "/repo/a" },
      { id: "other", title: "Other", workspace: "/repo/b" },
    ]);

    let liveReads = 0;
    const service = new SidecarService(convDir, summariesPath, snapDir, {
      loadConversationLive: (d, id, s) => {
        liveReads += 1;
        return loadConversationLiveNode(d, id, s);
      },
    });

    try {
      const first = service.getState({ conversationId: "live-wal" }, nowMs);
      expect(first.session?.turnCount).toBe(1);
      expect(first.session?.turns[0]?.timestampMs).toBe(nowMs - 20_200);
      expect(liveReads).toBe(2);

      // Append turn into -wal without closing DB
      openDb
        .query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)")
        .run(3, 132, 3, null, encodeStepPayload("edit_file", nowMs - 500, nowMs));
      openDb
        .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
        .run(
          1,
          encodeGenMetadataBlob({
            freshInputTokens: 5_000,
            cacheReadTokens: 30_000,
            modelLabel: "Gemini 4 Hydrogen",
            stepIndices: [3],
          }),
        );

      const second = service.getState({ conversationId: "live-wal" }, nowMs + 1000);
      expect(second.session?.turnCount).toBe(2);
      expect(second.session?.turns[1]?.timestampMs).toBe(nowMs - 500);
      // Only live-wal was re-parsed; other.db remained cached
      expect(liveReads).toBe(3);
    } finally {
      openDb.close();
    }
  });

  test("getTtlCurve scans all DBs resiliently, caches results, extracts filters, and supports forceRefresh", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const baseMs = 1_760_000_000_000;
    // Session A: Hydrogen on /repo/alpha, 2 clean transitions (60s -> 0-2m, 180s -> 2-5m)
    createSessionDb(join(convDir, "sess-a.db"), [
      { fresh: 30_000, cache: 0, model: "Gemini 4 Hydrogen", tsMs: baseMs },
      { fresh: 2_000, cache: 30_000, model: "Gemini 4 Hydrogen", tsMs: baseMs + 60_000 },
      { fresh: 1_000, cache: 32_000, model: "Gemini 4 Hydrogen", tsMs: baseMs + 240_000 },
    ]);
    // Session B: Neon on /repo/beta, 1 clean transition (400s gap -> 5-8m bucket, MISS)
    createSessionDb(join(convDir, "sess-b.db"), [
      { fresh: 40_000, cache: 0, model: "Gemini 3.8 Neon", tsMs: baseMs },
      { fresh: 42_000, cache: 0, model: "Gemini 3.8 Neon", tsMs: baseMs + 400_000 },
    ]);
    // Corrupted DB -> skipped without aborting
    writeFileSync(join(convDir, "broken.db"), "corrupt-bytes");

    createSummariesDb(summariesPath, [
      { id: "sess-a", title: "Alpha Hydrogen", workspace: "/repo/alpha" },
      { id: "sess-b", title: "Beta Neon", workspace: "/repo/beta" },
    ]);

    let liveReads = 0;
    const service = new SidecarService(convDir, summariesPath, snapDir, {
      loadConversationLive: (d, id, s) => {
        liveReads += 1;
        return loadConversationLiveNode(d, id, s);
      },
    });

    const res1 = service.getTtlCurve({}, baseMs + 500_000);
    expect(res1.skippedErrors).toBe(1);
    expect(res1.models).toEqual(["Gemini 3.8 Neon", "Gemini 4 Hydrogen"]);
    expect(res1.workspaces).toEqual(["/repo/alpha", "/repo/beta"]);
    expect(res1.report.totalTransitions).toBe(3);
    expect(res1.report.scannedSessions).toBe(2);
    expect(liveReads).toBe(3); // 2 healthy + 1 broken attempted once

    // Filtered call with forceRefresh=false -> 0 additional liveReads!
    const resFiltered = service.getTtlCurve(
      { workspaceFilter: "/repo/alpha", modelFilter: "hydrogen" },
      baseMs + 501_000,
    );
    expect(liveReads).toBe(3);
    expect(resFiltered.models).toEqual(["Gemini 3.8 Neon", "Gemini 4 Hydrogen"]);
    expect(resFiltered.workspaces).toEqual(["/repo/alpha", "/repo/beta"]);
    expect(resFiltered.report.scannedSessions).toBe(1);
    expect(resFiltered.report.totalTransitions).toBe(2);
    expect(resFiltered.report.under200k.buckets.find((b) => b.bucket === "0-2m")?.transitions).toBe(1);
    expect(resFiltered.report.under200k.buckets.find((b) => b.bucket === "2-5m")?.transitions).toBe(1);

    // forceRefresh=true re-reads all 3 DBs
    const resForced = service.getTtlCurve({ forceRefresh: true }, baseMs + 502_000);
    expect(liveReads).toBe(6);
    expect(resForced.skippedErrors).toBe(1);
    expect(resForced.computedAtMs).toBe(baseMs + 502_000);
    expect(readdirSync(snapDir)).toEqual([]);
  });
});
