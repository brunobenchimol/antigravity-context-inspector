import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSession } from "../src/core/analyzer.ts";
import { analyzeContextBreakdown, selectLatestSnapshotBlob, type ContextStepRef } from "../src/core/context-breakdown.ts";
import { parseGenMetadata } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { buildSessionHygiene } from "../src/core/session-hygiene.ts";
import { parseToolStep, type ToolStepRecord } from "../src/core/steps.ts";
import { SidecarService } from "../src/sidecar/cache.ts";
import { MAX_HYGIENE_CACHE_ENTRIES } from "../src/sidecar/hygiene.ts";
import { loadConversationRaw } from "../src/storage/bun-sqlite.ts";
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
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-sidecar-hyg-"));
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

function encodeGenBlob(fresh: number, cache: number, stepIndices: number[]): Uint8Array {
  const usage = [...encodeVar(2, fresh), ...encodeVar(3, 120), ...encodeVar(5, cache)];
  const ctxOuter = encodeBytes(10, encodeVar(4, DEFAULT_CONTEXT_LIMIT));
  const inner = [...encodeBytes(4, usage), ...encodeBytes(9, ctxOuter), ...encodeStr(21, "Gemini 4 Hydrogen")];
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

function createSummariesDb(dbPath: string, rows: Array<{ id: string; title: string; workspaces: string[] }>): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_uris TEXT
    );
  `);
  const ins = db.query("INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)");
  for (const r of rows) {
    ins.run(r.id, r.title, JSON.stringify(r.workspaces));
  }
  db.close();
}

function createRichSessionDb(dbPath: string, nowMs: number, keepOpen = false): Database | null {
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

  insStep.run(1, 132, 3, null, encodeStep("c1", "read_file", { Path: "/repo/src/a.ts" }, "a".repeat(4000), nowMs - 5000, 0));
  insStep.run(2, 132, 3, null, encodeStep("c2", "read_file", { Path: "/repo/src/a.ts" }, "a".repeat(4000), nowMs - 4000, 0));
  insStep.run(3, 132, 3, null, encodeStep("c3", "run_command", { CommandLine: "bun test" }, "Command exited with code 1.", nowMs - 3000, 0));
  insStep.run(4, 132, 7, "permission denied", encodeStep("c4", "write_file", { Path: "/repo/src/b.ts" }, "", nowMs - 2000, 0));
  insGen.run(0, encodeGenBlob(25_000, 0, [1, 2, 3, 4]));
  insGen.run(1, encodeGenBlob(6_000, 25_000, []));

  if (keepOpen) return db;
  db.close();
  return null;
}

describe("SidecarService on-demand getSessionHygiene", () => {
  test("matches buildSessionHygiene exactly, never runs during getState() or getTtlCurve(), caches by WAL signature and honors forceRefresh", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    const convId = "sess-hyg-1";
    const dbPath = join(convDir, `${convId}.db`);
    const openDb = createRichSessionDb(dbPath, nowMs, true)!;
    createSummariesDb(summariesPath, [{ id: convId, title: "Hygiene Parity", workspaces: ["/repo"] }]);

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

    // Polling getState() and running getTtlCurve() must NEVER invoke hygiene parsing or includeLastGenBlob
    const state = service.getState({ conversationId: convId }, nowMs);
    expect(state.session?.turnCount).toBe(2);
    service.getTtlCurve({}, nowMs);
    expect(service.getHygieneStats()).toEqual({ parses: 0, cacheHits: 0 });
    expect(liveCalls.every((c) => !c.includeLastGenBlob)).toBe(true);

    // Compute via CLI/core pipeline (bun-sqlite + buildSessionHygiene) for exact parity
    const bunRaw = loadConversationRaw(convDir, convId, { includeLastGenBlob: true })!;
    const genTurns = bunRaw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
    const toolSteps: ToolStepRecord[] = [];
    const steps: ContextStepRef[] = [];
    for (const r of bunRaw.stepRows) {
      const ts = parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload);
      if (ts) toolSteps.push(ts);
      steps.push({ stepIdx: r.idx, stepType: r.step_type, toolStep: ts });
    }
    const analysis = analyzeSession(
      { conversationId: convId, title: "Hygiene Parity", lastModifiedTime: new Date(bunRaw.fileMtimeMs).toISOString() },
      genTurns,
      toolSteps,
    );
    const chosen = selectLatestSnapshotBlob(bunRaw.genRows);
    const chosenTurn = chosen ? genTurns.find((g) => g.genIdx === chosen.idx) : genTurns[genTurns.length - 1];
    const breakdown = analyzeContextBreakdown({
      analysis,
      lastGenBlob: chosen?.data ?? bunRaw.lastGenBlob,
      steps,
      genIdx: chosen?.idx ?? chosenTurn?.genIdx ?? null,
      contextLimitTokens: chosenTurn?.contextLimitTokens,
    });
    const expected = buildSessionHygiene(analysis, toolSteps, breakdown, { workspaceUris: ["/repo"] });

    // On-demand Sidecar hygiene call
    const res1 = service.getSessionHygiene({ conversationId: convId }, nowMs + 1000);
    expect(res1.cached).toBe(false);
    expect(res1.turnCount).toBe(2);
    expect(res1.report).toEqual(expected);
    expect(res1.report?.writeChurn.writeFileErrors).toBe(1);
    expect(res1.report?.commands.topCommands[0]?.errors).toBe(1);
    expect(service.getHygieneStats()).toEqual({ parses: 1, cacheHits: 0 });
    expect(liveCalls.filter((c) => c.includeLastGenBlob).length).toBe(1);

    // Second call hits cache
    const res2 = service.getSessionHygiene({ conversationId: convId }, nowMs + 2000);
    expect(res2.cached).toBe(true);
    expect(res2.signature).toBe(res1.signature);
    expect(res2.report).toEqual(expected);
    expect(service.getHygieneStats()).toEqual({ parses: 1, cacheHits: 1 });

    // forceRefresh recomputes despite unchanged signature
    const resForced = service.getSessionHygiene({ conversationId: convId, forceRefresh: true }, nowMs + 3000);
    expect(resForced.cached).toBe(false);
    expect(resForced.computedAtMs).toBe(nowMs + 3000);
    expect(service.getHygieneStats()).toEqual({ parses: 2, cacheHits: 1 });

    // WAL mutation invalidates signature on next hygiene request, while getState() still does not compute hygiene
    openDb.query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)").run(
      5,
      132,
      3,
      null,
      encodeStep("c5", "edit_file", { Path: "/repo/src/b.ts" }, "ok", nowMs + 4000, 1),
    );
    openDb.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(2, encodeGenBlob(2_000, 31_000, [5]));

    const stateAfterWal = service.getState({ conversationId: convId }, nowMs + 5000);
    expect(stateAfterWal.session?.turnCount).toBe(3);
    expect(service.getHygieneStats()).toEqual({ parses: 2, cacheHits: 1 });

    const res3 = service.getSessionHygiene({ conversationId: convId }, nowMs + 6000);
    expect(res3.cached).toBe(false);
    expect(res3.turnCount).toBe(3);
    expect(res3.signature).not.toBe(res1.signature);
    expect(res3.report?.writeChurn.topEditedFiles[0]?.editCalls).toBe(1);
    expect(service.getHygieneStats()).toEqual({ parses: 3, cacheHits: 1 });

    openDb.close();
  });

  test("enforces bounded LRU cache (10 sessions), separates domainPath keys, and handles missing IDs safely", () => {
    const root = makeTempDir();
    const convDir = join(root, "conversations");
    const snapDir = join(root, "snapshots");
    const summariesPath = join(root, "conversation_summaries.db");
    mkdirSync(convDir, { recursive: true });

    const nowMs = 1_760_000_000_000;
    for (let i = 1; i <= MAX_HYGIENE_CACHE_ENTRIES + 1; i++) {
      const p = join(convDir, `hyg-lru-${i}.db`);
      createRichSessionDb(p, nowMs - i * 1000, false);
      const sec = Math.floor((nowMs - i * 1000) / 1000);
      utimesSync(p, sec, sec);
    }

    const service = new SidecarService(convDir, summariesPath, snapDir);

    for (let i = 1; i <= MAX_HYGIENE_CACHE_ENTRIES; i++) {
      const res = service.getSessionHygiene({ conversationId: `hyg-lru-${i}` }, nowMs);
      expect(res.cached).toBe(false);
      expect(res.report).not.toBeNull();
    }
    expect(service.getSessionHygiene({ conversationId: "hyg-lru-1" }, nowMs).cached).toBe(true);

    // 11th session evicts hyg-lru-2 while preserving hyg-lru-1
    expect(service.getSessionHygiene({ conversationId: "hyg-lru-11" }, nowMs).cached).toBe(false);
    expect(service.getSessionHygiene({ conversationId: "hyg-lru-1" }, nowMs).cached).toBe(true);
    expect(service.getSessionHygiene({ conversationId: "hyg-lru-2" }, nowMs).cached).toBe(false);

    // domainPath differentiates cache key and profile
    const domRes = service.getSessionHygiene({ conversationId: "hyg-lru-1", domainPath: "/src/" }, nowMs);
    expect(domRes.cached).toBe(false);
    expect(domRes.report?.identity.profile).toBe("MCP_OR_DOMAIN");
    expect(service.getSessionHygiene({ conversationId: "hyg-lru-1", domainPath: "/src/" }, nowMs).cached).toBe(true);

    // Missing or empty conversationId
    const missing = service.getSessionHygiene({ conversationId: "missing-id" }, nowMs);
    expect(missing.report).toBeNull();
    expect(missing.error).toBe("Conversation database not found");

    const empty = service.getSessionHygiene({ conversationId: "" }, nowMs);
    expect(empty.report).toBeNull();
    expect(empty.error).toBe("conversationId is required");
  });
});
