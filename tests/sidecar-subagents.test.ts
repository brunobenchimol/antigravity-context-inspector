import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { SidecarService } from "../src/sidecar/cache.ts";
import { MAX_SUBAGENT_TREE_CACHE_ENTRIES } from "../src/sidecar/subagents.ts";
import {
  listAllConversationsNode,
  listRecentConversationsNode,
  loadChildSessionSummariesNode,
  loadConversationLiveNode,
  loadSummaryHintsNode,
  statDbSignatureNode,
  type LoadConversationLiveOptions,
} from "../src/storage/node-sqlite.ts";

const tempDirs: string[] = [];
const enc = new TextEncoder();

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-sidecar-sub-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function encodeVarint(v: number): number[] {
  const out: number[] = [];
  let n = v >>> 0;
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
}

function fBytes(field: number, bytes: number[]): number[] {
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes];
}

function fStr(field: number, s: string): number[] {
  return fBytes(field, [...enc.encode(s)]);
}

function fVarint(field: number, v: number): number[] {
  return [...encodeVarint((field << 3) | 0), ...encodeVarint(v)];
}

function encodeTimestampMsg(ms: number): number[] {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return [...fVarint(1, sec), ...fVarint(2, nanos)];
}

function encodeGenBlob(opts: {
  modelId?: string;
  modelLabel?: string;
  fresh?: number;
  cache?: number;
  out?: number;
  stepIndices?: number[];
  subagentType?: string;
}): Uint8Array {
  const usage = [
    ...(opts.fresh ? fVarint(2, opts.fresh) : []),
    ...(opts.out ? fVarint(3, opts.out) : []),
    ...(opts.cache ? fVarint(5, opts.cache) : []),
  ];
  const ctxOuter = fBytes(10, fVarint(4, DEFAULT_CONTEXT_LIMIT));
  const inner: number[] = [...fBytes(4, usage), ...fBytes(9, ctxOuter)];
  if (opts.modelId) inner.push(...fStr(19, opts.modelId));
  if (opts.modelLabel) inner.push(...fStr(21, opts.modelLabel));
  if (opts.subagentType) inner.push(...fBytes(20, [...fStr(1, "subagent_type"), ...fStr(2, opts.subagentType)]));
  const packedSteps = (opts.stepIndices ?? []).flatMap((idx) => encodeVarint(idx));
  return new Uint8Array([...fBytes(1, inner), ...(packedSteps.length > 0 ? fBytes(2, packedSteps) : [])]);
}

function encodeToolPayload(
  toolName: string,
  argsObj: Record<string, unknown>,
  createdAtMs: number,
  completedAtMs: number,
  genIdxRef = 0,
): Uint8Array {
  const call = [...fStr(1, "c1"), ...fStr(2, toolName), ...fStr(3, JSON.stringify(argsObj))];
  const meta = [
    ...fBytes(1, encodeTimestampMsg(createdAtMs)),
    ...fBytes(4, call),
    ...fBytes(8, encodeTimestampMsg(completedAtMs)),
    ...fBytes(20, fVarint(3, genIdxRef)),
  ];
  const exec = fBytes(2, fStr(1, "ok"));
  return new Uint8Array([...fBytes(5, meta), ...fBytes(140, exec)]);
}

function encodeEnvelopeOnlyPayload(createdAtMs: number, completedAtMs: number): Uint8Array {
  const meta = [...fBytes(1, encodeTimestampMsg(createdAtMs)), ...fBytes(8, encodeTimestampMsg(completedAtMs))];
  return new Uint8Array(fBytes(5, meta));
}

function createConvDb(dbPath: string, keepOpen = false): Database {
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(
    "CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details TEXT, step_payload BLOB);",
  );
  if (keepOpen) return db;
  return db;
}

describe("SidecarService subagent tree, root filtering & WAL cache", () => {
  test("matches CLI inspect --subagents exactly, filters roots in recentSessions without opening child DBs, and supports child drilldown", () => {
    const dataDir = makeTempDir();
    const convDir = join(dataDir, "conversations");
    const snapDir = join(dataDir, "snapshots");
    const summariesPath = join(dataDir, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const parentId = "b811b236-1111-2222-3333-444444444444";
    const otherRootId = "aaaa0000-1111-2222-3333-444444444444";
    const childOkId = "f7cb32e9-1111-2222-3333-444444444444";
    const childZeroId = "64a2d3c8-1111-2222-3333-444444444444";

    const sumDb = new Database(summariesPath);
    sumDb.exec("PRAGMA journal_mode = WAL;");
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        agent_name TEXT
      );
    `);
    const insSum = sumDb.query("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)");
    insSum.run(parentId, "Root Investigation", 3, "2026-12-17T15:00:20Z", '["file:///repo/app"]', "", "");
    insSum.run(otherRootId, "Second Root", 1, "2026-12-17T14:50:00Z", '["file:///repo/app"]', "", "");
    insSum.run(childOkId, "", 2, "2026-12-17T15:00:10Z", '["file:///repo/app"]', parentId, "research");
    insSum.run(childZeroId, "", 2, "2026-12-17T15:00:05Z", '["file:///repo/app"]', parentId, "research");
    sumDb.close();

    const t0 = 1_797_519_560_000;
    const pDb = createConvDb(join(convDir, `${parentId}.db`), true);
    pDb.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
      encodeGenBlob({ modelId: "gemini-4-hydrogen", modelLabel: "Gemini 4 Hydrogen (High)", fresh: 25_000, out: 500, stepIndices: [1] }),
    );
    pDb.query("INSERT INTO steps VALUES (1, 132, 3, NULL, ?)").run(
      encodeToolPayload("invoke_subagent", { Role: "research" }, t0, t0 + 1000, 0),
    );

    const r2Path = join(convDir, `${otherRootId}.db`);
    const r2Db = createConvDb(r2Path, true);
    r2Db.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
      encodeGenBlob({ modelId: "gemini-4-hydrogen", modelLabel: "Gemini 4 Hydrogen (High)", fresh: 10_000, out: 100, stepIndices: [] }),
    );
    r2Db.close();
    const r2Sec = Math.floor((t0 - 60_000) / 1000);
    utimesSync(r2Path, r2Sec, r2Sec);

    const okDb = createConvDb(join(convDir, `${childOkId}.db`), true);
    okDb.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
      encodeGenBlob({ modelId: "gemini-3.8-flash", modelLabel: "Gemini 3.8 Flash (Medium)", fresh: 13_355, out: 427, stepIndices: [1, 2], subagentType: "research" }),
    );
    okDb.query("INSERT INTO steps VALUES (1, 132, 3, NULL, ?)").run(
      encodeToolPayload("call_mcp_tool", { ServerName: "docs" }, t0 + 5000, t0 + 6000, 0),
    );
    okDb.query("INSERT INTO steps VALUES (2, 132, 3, NULL, ?)").run(
      encodeToolPayload("write_file", { Path: "/repo/app/out.ts" }, t0 + 7000, t0 + 9000, 0),
    );

    const zDb = createConvDb(join(convDir, `${childZeroId}.db`), true);
    zDb.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
      encodeGenBlob({ modelLabel: "Gemini 4 Argon (High)", fresh: 0, cache: 0, out: 0, stepIndices: [], subagentType: "research" }),
    );
    zDb.query("INSERT INTO steps VALUES (0, 101, 3, NULL, ?)").run(encodeEnvelopeOnlyPayload(t0 + 1000, t0 + 1010));
    zDb.query("INSERT INTO steps VALUES (1, 17, 3, NULL, ?)").run(encodeEnvelopeOnlyPayload(t0 + 1200, t0 + 1400));
    zDb.close();

    const liveReads: Array<{ id: string; includeLastGenBlob: boolean }> = [];
    const service = new SidecarService(convDir, summariesPath, snapDir, {
      statDbSignature: statDbSignatureNode,
      listRecentConversations: listRecentConversationsNode,
      listAllConversations: listAllConversationsNode,
      loadChildSessionSummaries: loadChildSessionSummariesNode,
      loadConversationLive: (dir, id, snap, opts?: LoadConversationLiveOptions) => {
        liveReads.push({ id, includeLastGenBlob: Boolean(opts?.includeLastGenBlob) });
        return loadConversationLiveNode(dir, id, snap, opts);
      },
      loadSummaryHints: loadSummaryHintsNode,
    });

    // 1. Polling getState() on root must NEVER open child .db files or run subagent tree parsing
    const rootState = service.getState({ conversationId: parentId }, t0 + 20_000);
    expect(rootState.recentSessions.map((r) => r.conversationId)).toEqual([parentId, otherRootId]);
    expect(rootState.recentSessions.find((r) => r.conversationId === parentId)?.subagentCount).toBe(2);
    expect(rootState.recentSessions.find((r) => r.conversationId === otherRootId)?.subagentCount).toBe(0);
    expect(rootState.primaryModel).toBe("Gemini 4 Hydrogen (High)");
    expect(rootState.parentConversationId).toBeNull();
    expect(rootState.rootConversationId).toBe(parentId);
    expect(rootState.rootSubagentCount).toBe(2);
    expect(liveReads.some((c) => c.id === childOkId || c.id === childZeroId)).toBe(false);
    expect(service.getSubagentStats()).toEqual({ parses: 0, cacheHits: 0 });

    // 2. getTtlCurve() must NOT compute subagent trees
    service.getTtlCurve({}, t0 + 21_000);
    expect(service.getSubagentStats()).toEqual({ parses: 0, cacheHits: 0 });

    // 3. Focusing a child in getState() analyzes child while keeping recentSessions strictly roots
    const childState = service.getState({ conversationId: childOkId }, t0 + 22_000);
    expect(childState.session?.conversationId).toBe(childOkId);
    expect(childState.primaryModel).toBe("Gemini 3.8 Flash (Medium)");
    expect(childState.parentConversationId).toBe(parentId);
    expect(childState.agentName).toBe("research");
    expect(childState.rootConversationId).toBe(parentId);
    expect(childState.rootSubagentCount).toBe(2);
    expect(childState.recentSessions.map((r) => r.conversationId)).toEqual([parentId, otherRootId]);
    expect(childState.activeSessions.some((a) => a.conversationId === childOkId)).toBe(false);

    // 4. Exact parity between Sidecar getSubagentTree and CLI inspect --subagents --format json
    const inspectProc = Bun.spawnSync(
      ["bun", "run", "src/cli/index.ts", "inspect", parentId, "--tree", "--format", "json", "--data-dir", dataDir],
      { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );
    expect(inspectProc.exitCode).toBe(0);
    const cliTree = JSON.parse(new TextDecoder().decode(inspectProc.stdout)).subagentTree;

    const treeRes1 = service.getSubagentTree({ parentConversationId: parentId }, t0 + 30_000);
    expect(treeRes1.cached).toBe(false);
    expect(treeRes1.tree).toEqual(cliTree);
    expect(treeRes1.tree?.rollup.childrenFreshInput).toBe(13_355);
    expect(treeRes1.tree?.rollup.childrenCacheRead).toBe(0);
    expect(service.getSubagentStats()).toEqual({ parses: 1, cacheHits: 0 });

    // 5. Cache hit on identical WAL signatures
    const treeRes2 = service.getSubagentTree({ parentConversationId: parentId }, t0 + 31_000);
    expect(treeRes2.cached).toBe(true);
    expect(treeRes2.signature).toBe(treeRes1.signature);
    expect(treeRes2.tree).toEqual(cliTree);
    expect(service.getSubagentStats()).toEqual({ parses: 1, cacheHits: 1 });

    // 6. forceRefresh recomputes despite identical signature
    const treeForced = service.getSubagentTree({ parentConversationId: parentId, forceRefresh: true }, t0 + 32_000);
    expect(treeForced.cached).toBe(false);
    expect(treeForced.computedAtMs).toBe(t0 + 32_000);
    expect(service.getSubagentStats()).toEqual({ parses: 2, cacheHits: 1 });

    // 7. Child WAL mutation invalidates combined WAL signature
    okDb.query("INSERT INTO steps VALUES (3, 132, 3, NULL, ?)").run(
      encodeToolPayload("edit_file", { Path: "/repo/app/out.ts" }, t0 + 10_000, t0 + 11_000, 0),
    );
    const treeAfterChildWal = service.getSubagentTree({ parentConversationId: parentId }, t0 + 33_000);
    expect(treeAfterChildWal.cached).toBe(false);
    expect(treeAfterChildWal.signature).not.toBe(treeRes1.signature);
    expect(treeAfterChildWal.tree?.rollup.combinedWriteCalls).toBe(2);
    expect(service.getSubagentStats()).toEqual({ parses: 3, cacheHits: 1 });

    // 8. Parent WAL mutation also invalidates combined signature
    pDb.query("INSERT INTO steps VALUES (2, 132, 3, NULL, ?)").run(
      encodeToolPayload("read_file", { Path: "/repo/app/README.md" }, t0 + 12_000, t0 + 12_500, 0),
    );
    const stateAfterParentWal = service.getState({ conversationId: parentId }, t0 + 34_000);
    expect(stateAfterParentWal.rootSignature).not.toBe(rootState.rootSignature);
    const treeAfterParentWal = service.getSubagentTree({ parentConversationId: parentId }, t0 + 35_000);
    expect(treeAfterParentWal.cached).toBe(false);
    expect(treeAfterParentWal.signature).not.toBe(treeAfterChildWal.signature);
    expect(readdirSync(snapDir)).toEqual([]);

    pDb.close();
    okDb.close();
  });

  test("enforces bounded LRU cache (10 roots) and handles missing/empty parentConversationId safely", () => {
    const dataDir = makeTempDir();
    const convDir = join(dataDir, "conversations");
    const snapDir = join(dataDir, "snapshots");
    const summariesPath = join(dataDir, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_797_519_560_000;
    const sumDb = new Database(summariesPath);
    sumDb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT);");
    const ins = sumDb.query("INSERT INTO conversation_summaries VALUES (?, ?, '')");
    for (let i = 1; i <= MAX_SUBAGENT_TREE_CACHE_ENTRIES + 1; i++) {
      const id = `root-lru-${i}`;
      const p = join(convDir, `${id}.db`);
      const db = createConvDb(p);
      db.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
        encodeGenBlob({ modelId: "gemini-4-hydrogen", modelLabel: "Gemini 4 Hydrogen", fresh: 10_000, out: 100 }),
      );
      db.close();
      const sec = Math.floor((nowMs - i * 1000) / 1000);
      utimesSync(p, sec, sec);
      ins.run(id, `Root ${i}`);
    }
    sumDb.close();

    const service = new SidecarService(convDir, summariesPath, snapDir);
    for (let i = 1; i <= MAX_SUBAGENT_TREE_CACHE_ENTRIES; i++) {
      const r = service.getSubagentTree({ parentConversationId: `root-lru-${i}` }, nowMs);
      expect(r.cached).toBe(false);
      expect(r.tree).not.toBeNull();
      expect(r.tree?.rollup.childrenFreshInput).toBe(0);
      expect(r.tree?.rollup.childrenCacheRead).toBe(0);
    }
    expect(service.getSubagentTree({ parentConversationId: "root-lru-1" }, nowMs).cached).toBe(true);

    // 11th root evicts root-lru-2 while preserving root-lru-1
    expect(service.getSubagentTree({ parentConversationId: "root-lru-11" }, nowMs).cached).toBe(false);
    expect(service.getSubagentTree({ parentConversationId: "root-lru-1" }, nowMs).cached).toBe(true);
    expect(service.getSubagentTree({ parentConversationId: "root-lru-2" }, nowMs).cached).toBe(false);

    const empty = service.getSubagentTree({ parentConversationId: "" }, nowMs);
    expect(empty.tree).toBeNull();
    expect(empty.error).toBe("parentConversationId is required");

    const missing = service.getSubagentTree({ parentConversationId: "non-existent-root" }, nowMs);
    expect(missing.tree).toBeNull();
    expect(missing.error).toBe("Parent conversation database not found");
  });
});
