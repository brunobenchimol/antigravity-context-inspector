import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import {
  formatMineSessionTitle,
  MAX_MINE_CACHE_ENTRIES,
  MineApiService,
} from "../src/sidecar/mine-api.ts";

const tempDirs: string[] = [];
const enc = new TextEncoder();

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-sidecar-mine-"));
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

function encodeTimestampMsg(ms: number): number[] {
  const seconds = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1_000_000;
  return [...encodeVar(1, seconds), ...encodeVar(2, nanos)];
}

function encodeGenBlob(fresh: number, cache: number, stepIndices: number[], model = "Gemini 4 Hydrogen"): Uint8Array {
  const usage = [...encodeVar(2, fresh), ...encodeVar(3, 180), ...encodeVar(5, cache)];
  const ctxOuter = encodeBytes(10, encodeVar(4, DEFAULT_CONTEXT_LIMIT));
  const inner = [...encodeBytes(4, usage), ...encodeBytes(9, ctxOuter), ...encodeStr(21, model)];
  const packedSteps = stepIndices.flatMap((idx) => encodeVarint(idx));
  return new Uint8Array([...encodeBytes(1, inner), ...encodeBytes(2, packedSteps)]);
}

function encodeStep(
  callId: string,
  toolName: string,
  argsObj: Record<string, unknown>,
  resultText: string,
  tsMs: number,
  genIdxRef: number,
): Uint8Array {
  const call = [...encodeStr(1, callId), ...encodeStr(2, toolName), ...encodeStr(3, JSON.stringify(argsObj))];
  const meta = [
    ...encodeBytes(1, encodeTimestampMsg(tsMs - 100)),
    ...encodeBytes(4, call),
    ...encodeBytes(8, encodeTimestampMsg(tsMs)),
    ...encodeBytes(20, encodeVar(3, genIdxRef)),
  ];
  const exec = encodeBytes(2, encodeStr(1, resultText));
  return new Uint8Array([...encodeBytes(5, meta), ...encodeBytes(140, exec)]);
}

interface SummaryRowSeed {
  id: string;
  title: string;
  workspaces: string[];
  mtimeIso: string;
  parentId?: string;
  agentName?: string;
}

function createSummariesDb(dbPath: string, rows: SummaryRowSeed[]): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT,
      last_modified_time TEXT,
      parent_conversation_id TEXT,
      agent_name TEXT
    );
  `);
  const ins = db.query(`
    INSERT INTO conversation_summaries
      (conversation_id, title, workspace_uris, last_modified_time, parent_conversation_id, agent_name)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(
      r.id,
      r.title,
      JSON.stringify(r.workspaces),
      r.mtimeIso,
      r.parentId ?? "",
      r.agentName ?? "",
    );
  }
  db.close();
}

interface StepSeed {
  idx: number;
  toolName: string;
  args: Record<string, unknown>;
  result: string;
  genIdxRef: number;
  isError?: boolean;
}

function createSessionDb(
  dbPath: string,
  turnCount: number,
  steps: StepSeed[],
  nowMs: number,
  keepOpen = false,
): Database | null {
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details TEXT, step_payload BLOB);
  `);
  const insGen = db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)");
  const insStep = db.query(
    "INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)",
  );

  for (const st of steps) {
    insStep.run(
      st.idx,
      132,
      st.isError ? 7 : 3,
      st.isError ? "command failed" : null,
      encodeStep(`c-${st.idx}`, st.toolName, st.args, st.result, nowMs - (100 - st.idx) * 1000, st.genIdxRef),
    );
  }

  for (let t = 0; t < turnCount; t++) {
    const turnStepIds = steps.filter((s) => s.genIdxRef === t).map((s) => s.idx);
    const fresh = t === 0 ? 32_000 : 4_000;
    const cache = t === 0 ? 0 : 32_000 + (t - 1) * 4_000;
    insGen.run(t, encodeGenBlob(fresh, cache, turnStepIds));
  }

  if (keepOpen) return db;
  db.close();
  const sec = nowMs / 1000;
  utimesSync(dbPath, sec, sec);
  return null;
}

describe("MineApiService (/api/mine)", () => {
  test("scope 'days': filters workspace, toggles withSubagents, returns workspaces, inlineScripts.groups, KPIs, and honors cache vs forceRefresh", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    const recentIso = new Date(nowMs - 3600_000).toISOString();
    const oldIso = new Date(nowMs - 10 * 86_400_000).toISOString();

    createSummariesDb(summariesPath, [
      { id: "sess-alpha", title: "Alpha Feature", workspaces: ["/repos/alpha"], mtimeIso: recentIso },
      { id: "sess-beta", title: "Beta Refactor", workspaces: ["/repos/beta"], mtimeIso: recentIso },
      {
        id: "sess-alpha-child",
        title: "Alpha Research Subagent",
        workspaces: ["/repos/alpha"],
        mtimeIso: recentIso,
        parentId: "sess-alpha",
        agentName: "research",
      },
      { id: "sess-old", title: "Old Session", workspaces: ["/repos/legacy"], mtimeIso: oldIso },
    ]);

    const openAlphaDb = createSessionDb(
      join(convDir, "sess-alpha.db"),
      6,
      [
        { idx: 1, toolName: "read_file", args: { Path: "/repos/alpha/src/index.ts" }, result: "x".repeat(4000), genIdxRef: 0 },
        { idx: 2, toolName: "read_file", args: { Path: "/repos/alpha/src/index.ts" }, result: "x".repeat(4000), genIdxRef: 1 },
        { idx: 3, toolName: "run_command", args: { CommandLine: "bun test" }, result: "ok", genIdxRef: 2 },
        { idx: 4, toolName: "run_command", args: { CommandLine: "bun -e \"console.log(42)\"" }, result: "42", genIdxRef: 3 },
        { idx: 5, toolName: "run_command", args: { CommandLine: "python3 -c \"print(1)\"" }, result: "1", genIdxRef: 4, isError: true },
      ],
      nowMs - 3600_000,
      true,
    )!;

    createSessionDb(
      join(convDir, "sess-beta.db"),
      5,
      [
        { idx: 1, toolName: "run_command", args: { CommandLine: "git status" }, result: "clean", genIdxRef: 0 },
      ],
      nowMs - 3600_000,
    );

    createSessionDb(
      join(convDir, "sess-alpha-child.db"),
      5,
      [
        { idx: 1, toolName: "run_command", args: { CommandLine: "node -e \"1+1\"" }, result: "2", genIdxRef: 0 },
      ],
      nowMs - 3600_000,
    );

    createSessionDb(
      join(convDir, "sess-old.db"),
      6,
      [{ idx: 1, toolName: "run_command", args: { CommandLine: "bun test" }, result: "ok", genIdxRef: 0 }],
      nowMs - 10 * 86_400_000,
    );

    try {
      const svc = new MineApiService(convDir, summariesPath, snapDir);

      // Default 5d, all workspaces, withSubagents: false
      const res1 = svc.getMineReport({ scope: "days", days: 5 }, nowMs);
      expect(res1.error).toBeUndefined();
      expect(res1.cached).toBe(false);
      expect(res1.scope).toBe("days");
      expect(res1.days).toBe(5);
      expect(res1.withSubagents).toBe(false);
      expect(res1.workspaces).toEqual(["/repos/alpha", "/repos/beta"]);
      expect(res1.report!.header.validSessions).toBe(2);
      expect(res1.report!.header.subagentsIgnored).toBe(1);
      expect(res1.kpis.totalCommands).toBe(4);
      expect(res1.kpis.totalInlineCalls).toBe(2);
      expect(res1.kpis.inlineSharePct).toBe(50);
      expect(res1.kpis.totalDuplicateReads).toBeGreaterThanOrEqual(1);
      expect(res1.kpis.totalDuplicateTokens).toBeGreaterThan(0);
      expect(res1.report!.inlineScripts!.groups.map((g) => g.subcategory).sort()).toEqual([
        "eval:js_ts",
        "eval:python",
      ]);

      // Cache hit on identical request
      const res1Hit = svc.getMineReport({ scope: "days", days: 5 }, nowMs + 5000);
      expect(res1Hit.cached).toBe(true);
      expect(svc.getStats().runs).toBe(1);
      expect(svc.getStats().cacheHits).toBe(1);

      // forceRefresh bypasses cache
      const res1Forced = svc.getMineReport({ scope: "days", days: 5, forceRefresh: true }, nowMs + 6000);
      expect(res1Forced.cached).toBe(false);
      expect(svc.getStats().runs).toBe(2);

      // Workspace filter keeps full window workspaces list while filtering report
      const resAlpha = svc.getMineReport({ scope: "days", days: 5, workspace: "/repos/alpha" }, nowMs);
      expect(resAlpha.cached).toBe(false);
      expect(resAlpha.workspaces).toEqual(["/repos/alpha", "/repos/beta"]);
      expect(resAlpha.report!.header.validSessions).toBe(1);
      expect(resAlpha.report!.sessionScores[0]!.conversationId).toBe("sess-alpha");
      expect(resAlpha.kpis.totalCommands).toBe(3);
      expect(resAlpha.kpis.totalInlineCalls).toBe(2);

      // withSubagents: true includes child session and builds subagentTrees
      const resWithSubs = svc.getMineReport(
        { scope: "days", days: 5, workspace: "/repos/alpha", withSubagents: true },
        nowMs,
      );
      expect(resWithSubs.withSubagents).toBe(true);
      expect(resWithSubs.report!.header.validSessions).toBe(2);
      expect(resWithSubs.report!.subagentTrees?.length).toBe(1);
      expect(resWithSubs.kpis.totalCommands).toBe(4);
      expect(resWithSubs.kpis.totalInlineCalls).toBe(3);

      // WAL mutation invalidates cache automatically
      openAlphaDb
        .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
        .run(6, encodeGenBlob(4_000, 52_000, []));
      const resAfterWal = svc.getMineReport({ scope: "days", days: 5, workspace: "/repos/alpha" }, nowMs);
      expect(resAfterWal.cached).toBe(false);
      expect(resAfterWal.report!.sessionScores[0]!.turns).toBe(7);
    } finally {
      openAlphaDb.close();
    }
  });

  test("scope 'current': honors minTurns=1 for 2-turn session, aligns T# injection turns, validates missing sessionId, and isolates cache per sessionId with LRU cap", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    const recentIso = new Date(nowMs - 120_000).toISOString();

    const seeds: SummaryRowSeed[] = [
      { id: "short-a", title: "Short Two-Turn Session", workspaces: ["/repos/demo"], mtimeIso: recentIso },
      { id: "short-b", title: "Another Short Session", workspaces: ["/repos/demo"], mtimeIso: recentIso },
    ];
    for (let i = 1; i <= 8; i++) {
      seeds.push({ id: `lru-${i}`, title: `LRU ${i}`, workspaces: ["/repos/demo"], mtimeIso: recentIso });
    }
    createSummariesDb(summariesPath, seeds);

    // 2 turns: step 1 injected at genIdx 1 (precedingTools of T1)
    createSessionDb(
      join(convDir, "short-a.db"),
      2,
      [
        { idx: 1, toolName: "run_command", args: { CommandLine: "bun -e \"console.log('hi')\"" }, result: "hi", genIdxRef: 0 },
        { idx: 2, toolName: "run_command", args: { CommandLine: "git status" }, result: "ok", genIdxRef: 0 },
      ],
      nowMs - 120_000,
    );
    createSessionDb(
      join(convDir, "short-b.db"),
      2,
      [
        { idx: 1, toolName: "run_command", args: { CommandLine: "python3 -c \"print('b')\"" }, result: "b", genIdxRef: 0 },
      ],
      nowMs - 120_000,
    );
    for (let i = 1; i <= 8; i++) {
      createSessionDb(join(convDir, `lru-${i}.db`), 2, [], nowMs - 120_000);
    }

    const svc = new MineApiService(convDir, summariesPath, snapDir);

    // Missing sessionId returns clean error
    const missingErr = svc.getMineReport({ scope: "current" }, nowMs);
    expect(missingErr.report).toBeNull();
    expect(missingErr.error).toContain("sessionId");

    // In days scope (minTurns=5), 2-turn sessions are discarded
    const daysRes = svc.getMineReport({ scope: "days", days: 5 }, nowMs);
    expect(daysRes.report!.header.validSessions).toBe(0);

    // In current scope (minTurns=1), 2-turn session is mined with aligned T# injection turn
    const curA = svc.getMineReport({ scope: "current", sessionId: "short-a" }, nowMs);
    expect(curA.error).toBeUndefined();
    expect(curA.cached).toBe(false);
    expect(curA.sessionId).toBe("short-a");
    expect(curA.sessionTitle).toBe("Short Two-Turn Session");
    expect(curA.report!.header.validSessions).toBe(1);
    expect(curA.report!.header.validTurns).toBe(2);
    expect(curA.kpis.totalCommands).toBe(2);
    expect(curA.kpis.totalInlineCalls).toBe(1);
    expect(curA.kpis.inlineSharePct).toBe(50);
    expect(curA.report!.inlineScripts!.events.length).toBe(1);
    // Tool executed after T0 enters context on T1 (matching Top 10 Injections convention)
    expect(curA.report!.inlineScripts!.events[0]!.turnIndex).toBe(1);
    expect(curA.report!.inlineScripts!.events[0]!.subcategory).toBe("eval:js_ts");

    // Second call for short-a hits cache; short-b is isolated and misses cache
    const curAHit = svc.getMineReport({ scope: "current", sessionId: "short-a" }, nowMs);
    expect(curAHit.cached).toBe(true);

    const curB = svc.getMineReport({ scope: "current", sessionId: "short-b" }, nowMs);
    expect(curB.cached).toBe(false);
    expect(curB.sessionId).toBe("short-b");
    expect(curB.report!.inlineScripts!.events[0]!.subcategory).toBe("eval:python");

    // LRU cap stays <= MAX_MINE_CACHE_ENTRIES (8)
    for (let i = 1; i <= 8; i++) {
      svc.getMineReport({ scope: "current", sessionId: `lru-${i}` }, nowMs);
    }
    expect(svc.getCacheSize()).toBe(MAX_MINE_CACHE_ENTRIES);
  });

  test("scope 'current': deduplicates id — id labels and formats subagent sessionTitle, pill, and KPI subtext", () => {
    expect(formatMineSessionTitle("4326f2e4-aaaa-bbbb", "", "ingestor_extractor")).toBe("[ingestor_extractor]");
    expect(formatMineSessionTitle("4326f2e4-aaaa-bbbb", "4326f2e4", "ingestor_extractor")).toBe("[ingestor_extractor]");
    expect(formatMineSessionTitle("4326f2e4-aaaa-bbbb", "4326f2e4-aaaa-bbbb", "[ingestor_extractor]")).toBe("[ingestor_extractor]");
    expect(formatMineSessionTitle("4326f2e4-aaaa-bbbb", "4326f2e4", "")).toBe("");
    expect(formatMineSessionTitle("4326f2e4-aaaa-bbbb", "4326f2e4-aaaa-bbbb", "4326f2e4")).toBe("");
    expect(formatMineSessionTitle("4326f2e4-aaaa-bbbb", "Real Title", "ingestor_extractor")).toBe("Real Title [ingestor_extractor]");
    expect(formatMineSessionTitle("4326f2e4-aaaa-bbbb", "Real Title", "")).toBe("Real Title");

    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });
    const nowMs = 1_760_000_000_000;
    const recentIso = new Date(nowMs - 60_000).toISOString();
    const subId = "4326f2e4-1111-2222-3333";
    const plainId = "9988aabb-1111-2222-3333";

    createSummariesDb(summariesPath, [
      { id: "parent-1", title: "Parent Session", workspaces: ["/repos/demo"], mtimeIso: recentIso },
      { id: subId, title: "4326f2e4", workspaces: ["/repos/demo"], mtimeIso: recentIso, parentId: "parent-1", agentName: "ingestor_extractor" },
      { id: plainId, title: "", workspaces: ["/repos/demo"], mtimeIso: recentIso },
    ]);
    createSessionDb(join(convDir, `${subId}.db`), 2, [], nowMs - 60_000);
    createSessionDb(join(convDir, `${plainId}.db`), 2, [], nowMs - 60_000);

    const svc = new MineApiService(convDir, summariesPath, snapDir);
    const subRes = svc.getMineReport({ scope: "current", sessionId: subId }, nowMs);
    expect(subRes.error).toBeUndefined();
    expect(subRes.sessionTitle).toBe("[ingestor_extractor]");

    const plainRes = svc.getMineReport({ scope: "current", sessionId: plainId }, nowMs);
    expect(plainRes.error).toBeUndefined();
    expect(plainRes.sessionTitle).toBe("");

    // Execute real mine-render.js helpers against API responses
    const renderWin: { MineRender?: { formatCurrentSessionPill: (id: string, title: string, agent?: string) => string; renderMineContent: (d: unknown, s: unknown, c: unknown) => string } } = {};
    new Function("window", readFileSync(join(import.meta.dir, "../src/sidecar/mine-render.js"), "utf8"))(renderWin);
    const mr = renderWin.MineRender!;
    expect(mr.formatCurrentSessionPill(subId, subRes.sessionTitle)).toBe("Session: 4326f2e4 — [ingestor_extractor]");
    expect(mr.formatCurrentSessionPill(plainId, "9988aabb")).toBe("Session: 9988aabb");
    expect(mr.formatCurrentSessionPill(plainId, plainId)).toBe("Session: 9988aabb");

    const fmtCtx = { fmt: (n: number) => String(n), fmtK: (n: number) => String(n), fmtPct: (n: number) => `${n}%`, esc: (s: string) => s };
    const subHtml = mr.renderMineContent(subRes, { inlineExpanded: false }, fmtCtx);
    expect(subHtml).toContain("[ingestor_extractor]");
    expect(subHtml).not.toContain("4326f2e4 — 4326f2e4");
    const plainHtml = mr.renderMineContent(plainRes, { inlineExpanded: false }, fmtCtx);
    expect(plainHtml).not.toContain("9988aabb — 9988aabb");
    expect(plainHtml).toContain("9988aabb");
  });
});
