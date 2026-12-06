import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { MAX_BREAKDOWN_CACHE_ENTRIES } from "../src/sidecar/breakdown.ts";
import { SidecarService } from "../src/sidecar/cache.ts";
import {
  listAllConversationsNode,
  listRecentConversationsNode,
  loadConversationLiveNode,
  loadSummaryHintsNode,
  statDbSignatureNode,
  type LoadConversationLiveOptions,
} from "../src/storage/node-sqlite.ts";

const tempDirs: string[] = [];
const enc = new TextEncoder();

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-sidecar-bd-"));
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

function encodeBytes(fieldNum: number, bytes: number[] | Uint8Array): number[] {
  const arr = Array.isArray(bytes) ? bytes : Array.from(bytes);
  return [...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(arr.length), ...arr];
}

function encodeVar(fieldNum: number, value: number): number[] {
  return [...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(value)];
}

function encodeStr(fieldNum: number, text: string): number[] {
  return encodeBytes(fieldNum, enc.encode(text));
}

function encodeCtxCategory(id: number, name: string, tokens: number, itemsCount = 1): number[] {
  const out = [...encodeStr(1, name), ...encodeVar(2, id), ...encodeVar(4, tokens)];
  for (let i = 0; i < itemsCount; i++) {
    out.push(...encodeBytes(5, [0x08, 0x01]));
  }
  return out;
}

function encodeRichGenBlob(opts: {
  fresh: number;
  cache: number;
  model: string;
  contextLimitTokens?: number;
  stepIndices: number[];
  withSnapshot?: boolean;
}): Uint8Array {
  const usage = [...encodeVar(2, opts.fresh), ...encodeVar(3, 150), ...encodeVar(5, opts.cache)];
  const ctxCategories = opts.withSnapshot
    ? [
        ...encodeBytes(1, encodeCtxCategory(1, "System Prompt", 12_000, 1)),
        ...encodeBytes(1, encodeCtxCategory(2, "Tools", 8_000, 10)),
        ...encodeBytes(1, encodeCtxCategory(3, "Rules", 2_000, 2)),
      ]
    : [];
  const ctxInner = [
    ...(opts.contextLimitTokens ? encodeVar(4, opts.contextLimitTokens) : []),
    ...(ctxCategories.length > 0 ? encodeBytes(3, ctxCategories) : []),
  ];
  const ctxOuter = encodeBytes(10, ctxInner);

  const messages: number[] = [];
  if (opts.withSnapshot) {
    const tc1 = [
      ...encodeStr(1, "call-1"),
      ...encodeStr(2, "view_file"),
      ...encodeStr(3, '{"AbsolutePath":"/repo/src/app.ts"}'),
    ];
    const tc2 = [
      ...encodeStr(1, "call-2"),
      ...encodeStr(2, "view_file"),
      ...encodeStr(3, '{"AbsolutePath":"/repo/src/app.ts"}'),
    ];
    messages.push(
      ...encodeBytes(2, [...encodeVar(2, 1), ...encodeStr(3, "Inspect app.ts"), ...encodeVar(4, 20)]),
      ...encodeBytes(
        2,
        [...encodeVar(2, 2), ...encodeVar(4, 6_000), ...encodeVar(18, 1), ...encodeBytes(6, tc1)],
      ),
      ...encodeBytes(
        2,
        [...encodeVar(2, 3), ...encodeVar(4, 5_000), ...encodeStr(7, "call-1"), ...encodeVar(18, 1)],
      ),
      ...encodeBytes(
        2,
        [...encodeVar(2, 2), ...encodeVar(4, 6_000), ...encodeVar(18, 3), ...encodeBytes(6, tc2)],
      ),
      ...encodeBytes(
        2,
        [...encodeVar(2, 3), ...encodeVar(4, 5_000), ...encodeStr(7, "call-2"), ...encodeVar(18, 3)],
      ),
    );
  }

  const inner = [
    ...messages,
    ...encodeBytes(4, usage),
    ...encodeBytes(9, ctxOuter),
    ...encodeStr(21, opts.model),
  ];
  const packedSteps = opts.stepIndices.flatMap((idx) => encodeVarint(idx));
  return new Uint8Array([...encodeBytes(1, inner), ...encodeBytes(2, packedSteps)]);
}

function encodeTimestampMsg(ms: number): number[] {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return [...encodeVar(1, seconds), ...encodeVar(2, nanos)];
}

function encodeStepPayload(callId: string, toolName: string, path: string, tsMs: number): Uint8Array {
  const call = [...encodeStr(1, callId), ...encodeStr(2, toolName), ...encodeStr(3, `{"AbsolutePath":"${path}"}`)];
  const meta = [
    ...encodeBytes(1, encodeTimestampMsg(tsMs - 200)),
    ...encodeBytes(4, call),
    ...encodeBytes(8, encodeTimestampMsg(tsMs)),
  ];
  return new Uint8Array(encodeBytes(5, meta));
}

function createSessionDb(
  dbPath: string,
  turns: Array<{ fresh: number; cache: number; tsMs: number; withSnapshot?: boolean }>,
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
    insertStep.run(stepIdx, 132, 3, null, encodeStepPayload(`call-${i + 1}`, "view_file", "/repo/src/app.ts", t.tsMs));
    insertGen.run(
      i,
      encodeRichGenBlob({
        fresh: t.fresh,
        cache: t.cache,
        model: "Gemini 4 Hydrogen",
        contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
        stepIndices: [stepIdx],
        withSnapshot: t.withSnapshot,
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

describe("SidecarService on-demand getContextBreakdown", () => {
  test("never computes breakdown during getState(), caches by WAL signature, invalidates on WAL change, and honors forceRefresh", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    const dbPath = join(convDir, "sess-bd-1.db");
    const openDb = createSessionDb(
      dbPath,
      [{ fresh: 35_000, cache: 0, tsMs: nowMs - 10_000, withSnapshot: true }],
      { keepOpen: true },
    )!;

    const liveCalls: Array<{ id: string; includeLastGenBlob: boolean }> = [];
    const service = new SidecarService(convDir, summariesPath, snapDir, {
      statDbSignature: statDbSignatureNode,
      listRecentConversations: listRecentConversationsNode,
      listAllConversations: listAllConversationsNode,
      loadConversationLive: (dir, id, snap, opts?: LoadConversationLiveOptions) => {
        liveCalls.push({ id, includeLastGenBlob: Boolean(opts?.includeLastGenBlob) });
        return loadConversationLiveNode(dir, id, snap, opts);
      },
      loadSummaryHints: loadSummaryHintsNode,
    });

    // Polling getState() must NEVER trigger breakdown parsing or includeLastGenBlob
    const state1 = service.getState({ conversationId: "sess-bd-1" }, nowMs);
    expect(state1.session?.turnCount).toBe(1);
    expect(service.getBreakdownStats()).toEqual({ parses: 0, cacheHits: 0 });
    expect(liveCalls.every((c) => !c.includeLastGenBlob)).toBe(true);

    // First on-demand call computes snapshot breakdown with includeLastGenBlob: true
    const bd1 = service.getContextBreakdown({ conversationId: "sess-bd-1" }, nowMs + 1000);
    expect(bd1.cached).toBe(false);
    expect(bd1.turnCount).toBe(1);
    expect(bd1.breakdown?.source).toBe("snapshot");
    expect(bd1.breakdown?.currentContextTokens).toBe(35_000);
    expect(bd1.breakdown?.fixedOverheadTotal).toBeGreaterThan(0);
    expect(bd1.breakdown?.topDuplicateFiles.length).toBe(1);
    expect(service.getBreakdownStats()).toEqual({ parses: 1, cacheHits: 0 });
    expect(liveCalls.filter((c) => c.includeLastGenBlob).length).toBe(1);

    // Second call with unchanged WAL signature hits cache
    const bd2 = service.getContextBreakdown({ conversationId: "sess-bd-1" }, nowMs + 2000);
    expect(bd2.cached).toBe(true);
    expect(bd2.signature).toBe(bd1.signature);
    expect(service.getBreakdownStats()).toEqual({ parses: 1, cacheHits: 1 });

    // forceRefresh bypasses cache even when signature is unchanged
    const bdForced = service.getContextBreakdown(
      { conversationId: "sess-bd-1", forceRefresh: true },
      nowMs + 3000,
    );
    expect(bdForced.cached).toBe(false);
    expect(bdForced.computedAtMs).toBe(nowMs + 3000);
    expect(service.getBreakdownStats()).toEqual({ parses: 2, cacheHits: 1 });

    // Appending a new turn in WAL invalidates signature on next breakdown request
    openDb
      .query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)")
      .run(3, 132, 3, null, encodeStepPayload("call-2", "view_file", "/repo/src/app.ts", nowMs + 4000));
    openDb
      .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
      .run(
        1,
        encodeRichGenBlob({
          fresh: 6_000,
          cache: 35_000,
          model: "Gemini 4 Hydrogen",
          contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
          stepIndices: [3],
          withSnapshot: true,
        }),
      );

    // getState() updates turnCount without running breakdown
    const state2 = service.getState({ conversationId: "sess-bd-1" }, nowMs + 5000);
    expect(state2.session?.turnCount).toBe(2);
    expect(service.getBreakdownStats()).toEqual({ parses: 2, cacheHits: 1 });

    // Next getContextBreakdown detects new WAL signature and recomputes
    const bd3 = service.getContextBreakdown({ conversationId: "sess-bd-1" }, nowMs + 6000);
    expect(bd3.cached).toBe(false);
    expect(bd3.turnCount).toBe(2);
    expect(bd3.signature).not.toBe(bd1.signature);
    expect(bd3.breakdown?.currentContextTokens).toBe(41_000);
    expect(service.getBreakdownStats()).toEqual({ parses: 3, cacheHits: 1 });

    openDb.close();
  });

  test("enforces bounded LRU cache (10 sessions) and handles missing conversations safely", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    for (let i = 1; i <= MAX_BREAKDOWN_CACHE_ENTRIES + 1; i++) {
      createSessionDb(
        join(convDir, `lru-${i}.db`),
        [{ fresh: 20_000 + i * 1000, cache: 0, tsMs: nowMs - i * 1000, withSnapshot: false }],
        { mtimeMs: nowMs - i * 1000 },
      );
    }

    const service = new SidecarService(convDir, summariesPath, snapDir);

    // Populate 1..10 (omitting contextLimitTokens exercises DEFAULT_CONTEXT_LIMIT = 1_000_000)
    for (let i = 1; i <= MAX_BREAKDOWN_CACHE_ENTRIES; i++) {
      const res = service.getContextBreakdown({ conversationId: `lru-${i}` }, nowMs);
      expect(res.breakdown?.source).toBe("steps-fallback");
      expect(res.breakdown?.headroom.contextLimit).toBe(1_000_000);
      expect(res.cached).toBe(false);
    }
    // Touch lru-1 to make it MRU; lru-2 becomes LRU
    const hit1 = service.getContextBreakdown({ conversationId: "lru-1" }, nowMs);
    expect(hit1.cached).toBe(true);

    // Insert 11th session -> evicts lru-2 while keeping lru-1 cached
    const res11 = service.getContextBreakdown({ conversationId: "lru-11" }, nowMs);
    expect(res11.cached).toBe(false);
    expect(service.getContextBreakdown({ conversationId: "lru-1" }, nowMs).cached).toBe(true);
    expect(service.getContextBreakdown({ conversationId: "lru-2" }, nowMs).cached).toBe(false);

    // Missing conversation or empty ID returns structured error
    const missing = service.getContextBreakdown({ conversationId: "does-not-exist" }, nowMs);
    expect(missing.breakdown).toBeNull();
    expect(missing.error).toBeTruthy();

    const empty = service.getContextBreakdown({ conversationId: "" }, nowMs);
    expect(empty.breakdown).toBeNull();
    expect(empty.error).toBe("conversationId is required");
  });
});
