import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSessionsResilient } from "../src/cli/index.ts";
import { analyzeSession } from "../src/core/analyzer.ts";
import type { TtlCurveReport } from "../src/core/ttl-curve.ts";
import type { SessionSummary } from "../src/storage/driver.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-ctx-ttl-resilience-"));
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
  stepIndices: number[];
}): Uint8Array {
  const usage = [
    ...encodeFieldVarint(2, opts.freshInputTokens),
    ...encodeFieldVarint(3, 150),
    ...encodeFieldVarint(5, opts.cacheReadTokens),
  ];
  const packedSteps = opts.stepIndices.flatMap((idx) => encodeVarint(idx));
  const inner = [
    ...encodeFieldBytes(4, usage),
    ...encodeFieldBytes(21, Array.from(new TextEncoder().encode(opts.modelLabel))),
  ];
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
    ...encodeFieldBytes(3, Array.from(new TextEncoder().encode('{"Path":"a.ts"}'))),
  ];
  const meta = [
    ...encodeFieldBytes(1, encodeTimestampMsg(createdAtMs)),
    ...encodeFieldBytes(4, call),
    ...encodeFieldBytes(8, encodeTimestampMsg(completedAtMs)),
  ];
  return new Uint8Array(encodeFieldBytes(5, meta));
}

function makeSummary(id: string): SessionSummary {
  return {
    conversationId: id,
    title: `Session ${id}`,
    stepCount: 2,
    lastModifiedTime: "2026-12-05T10:00:00Z",
    workspaceUris: ["file:///repo"],
    parentConversationId: "",
  };
}

describe("CLI ttl-curve per-session resilience", () => {
  test("scanSessionsResilient catches per-session errors and counts empty & failed sessions", () => {
    const sessions = [
      makeSummary("good-1"),
      makeSummary("corrupt-2"),
      makeSummary("empty-3"),
      makeSummary("good-4"),
    ];

    const res = scanSessionsResilient("/unused", sessions, undefined, (_dir, summary) => {
      if (summary.conversationId === "corrupt-2") {
        throw new Error("SQLITE_NOTADB: file is not a database");
      }
      if (summary.conversationId === "empty-3") {
        return null;
      }
      return analyzeSession(
        {
          conversationId: summary.conversationId,
          title: summary.title,
          lastModifiedTime: summary.lastModifiedTime,
        },
        [],
        [],
      );
    });

    expect(res.attempted).toBe(4);
    expect(res.analyses.map((a) => a.conversationId)).toEqual(["good-1", "good-4"]);
    expect(res.skippedEmpty).toBe(1);
    expect(res.skippedErrors).toBe(1);
    expect(res.failedConversationIds).toEqual(["corrupt-2"]);
  });

  test("CLI ttl-curve skips corrupted .db files and outputs valid JSON for healthy sessions", () => {
    const dataDir = makeTempDir();
    const convDir = join(dataDir, "conversations");
    mkdirSync(convDir, { recursive: true });

    const summariesDb = new Database(join(dataDir, "conversation_summaries.db"));
    summariesDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
    `);
    summariesDb
      .query(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("bad-session", "Corrupt DB", 2, "2026-12-05T11:00:00Z", "[]", "");
    summariesDb
      .query(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("good-session", "Healthy DB", 2, "2026-12-05T10:00:00Z", "[]", "");
    summariesDb.close();

    // Sessão corrompida
    writeFileSync(join(convDir, "bad-session.db"), "corrupted-binary-payload");

    // Sessão saudável com 1 transição limpa (gap = 30s -> bucket 0-2m)
    const t0 = 1_700_000_000_000;
    const goodDb = new Database(join(convDir, "good-session.db"));
    goodDb.exec("PRAGMA journal_mode = WAL;");
    goodDb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details TEXT, step_payload BLOB);
    `);
    goodDb
      .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
      .run(
        0,
        encodeGenMetadataBlob({
          freshInputTokens: 20_000,
          cacheReadTokens: 0,
          modelLabel: "Gemini 4 Hydrogen",
          stepIndices: [1],
        }),
      );
    goodDb
      .query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)")
      .run(
        1,
        encodeGenMetadataBlob({
          freshInputTokens: 2_000,
          cacheReadTokens: 20_000,
          modelLabel: "Gemini 4 Hydrogen",
          stepIndices: [2],
        }),
      );
    goodDb
      .query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)")
      .run(1, 132, 3, null, encodeStepPayload("read_file", t0, t0 + 1_000));
    goodDb
      .query("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)")
      .run(2, 132, 3, null, encodeStepPayload("read_file", t0 + 31_000, t0 + 32_000));
    goodDb.close();

    const proc = Bun.spawnSync(
      ["bun", "run", "src/cli/index.ts", "ttl-curve", "--data-dir", dataDir, "--format", "json"],
      { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );

    expect(proc.exitCode).toBe(0);
    const stdout = new TextDecoder().decode(proc.stdout);
    const stderr = new TextDecoder().decode(proc.stderr);
    const report = JSON.parse(stdout) as TtlCurveReport;

    expect(report.scannedSessions).toBe(1);
    expect(report.totalTransitions).toBe(1);
    expect(report.under200k.buckets[0]?.bucket).toBe("0-2m");
    expect(report.under200k.buckets[0]?.hits).toBe(1);
    expect(stderr).toContain("1 sessão(ões) ilegível(is) ignorada(s)");
  });
});
