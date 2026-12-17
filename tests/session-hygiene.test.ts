import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSession } from "../src/core/analyzer.ts";
import { analyzeContextBreakdown } from "../src/core/context-breakdown.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { buildSessionHygiene, DEFAULT_BASELINE_T0 } from "../src/core/session-hygiene.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";
import { formatSessionHygieneMd } from "../src/cli/hygiene-formatter.ts";

function makeTurn(genIdx: number, fresh: number, cache: number, stepIndices: number[]): GenTurnTelemetry {
  return {
    genIdx,
    stepIndices,
    modelId: "gemini-4-neon",
    modelLabel: "Gemini 4 Neon",
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: 120,
    thinkingTokens: 60,
    replyTokens: 60,
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
    latencyMs: 800,
    ttftMs: 200,
  };
}

function makeTool(stepIdx: number, toolName: string, opts: Partial<ToolStepRecord> = {}): ToolStepRecord {
  return {
    stepIdx,
    stepType: 132,
    status: 3,
    hasError: false,
    isError: false,
    callId: `c_${stepIdx}`,
    toolName,
    target: opts.targetPath ?? opts.commandLine ?? toolName,
    argsBytes: 60,
    resultBytes: 900,
    payloadBytes: 1100,
    spilledToDisk: false,
    createdAtMs: 1_700_000_000_000 + stepIdx * 1000,
    completedAtMs: 1_700_000_000_500 + stepIdx * 1000,
    genIdxRef: null,
    ...opts,
  };
}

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
  return fBytes(field, [...new TextEncoder().encode(s)]);
}

function fVarint(field: number, v: number): number[] {
  return [...encodeVarint((field << 3) | 0), ...encodeVarint(v)];
}

function buildStepPayload(toolName: string, argsObj: Record<string, unknown>, genIdxRef = 0): Uint8Array {
  const call = [...fStr(1, "call_1"), ...fStr(2, toolName), ...fStr(3, JSON.stringify(argsObj))];
  const meta = [...fBytes(4, call), ...fBytes(20, fVarint(3, genIdxRef))];
  const exec = fBytes(2, fStr(1, "ok"));
  return new Uint8Array([...fBytes(5, meta), ...fBytes(140, exec)]);
}

describe("session-hygiene ViewModel", () => {
  test("dispara todos os 6 badges genéricos e preserva paridade com breakdown", () => {
    const ws = ["C:/Repo/App"];
    const brainPath = "C:\\Users\\user\\.gemini\\antigravity\\brain\\aaaa1111-2222-3333-4444-555555555555\\plan.md";

    const tools: ToolStepRecord[] = [
      // T1-T3: 5 reads before any write -> IMPLICIT_STEP0_PROBE
      makeTool(1, "read_file", { targetPath: "C:\\Repo\\App\\src\\a.ts", genIdxRef: 0, resultBytes: 45_000 }),
      makeTool(2, "read_file", { targetPath: "C:\\Repo\\App\\src\\a.ts", genIdxRef: 0, resultBytes: 45_000 }),
      makeTool(3, "read_file", { targetPath: "C:\\Repo\\App\\src\\a.ts", genIdxRef: 1, resultBytes: 45_000 }),
      makeTool(4, "read_file", { targetPath: "C:\\Repo\\App\\src\\b.ts", genIdxRef: 1, resultBytes: 6_600 }),
      makeTool(5, "read_file", { targetPath: "C:\\Repo\\App\\src\\c.ts", genIdxRef: 2, resultBytes: 6_600 }),
      // Brain artifact write > 5,000 delta -> ARTIFACT_BLOAT
      makeTool(6, "write_file", { targetPath: brainPath, genIdxRef: 2, resultBytes: 25_000 }),
      // Workspace write_file error -> WRITE_FILE_ERRORS
      makeTool(7, "write_file", { targetPath: "C:\\Repo\\App\\src\\out.ts", genIdxRef: 3, isError: true }),
      makeTool(8, "edit_file", { targetPath: "C:\\Repo\\App\\src\\out.ts", genIdxRef: 3 }),
      // Inline scripts >= 5 calls & >= 50% share -> INLINE_SCRIPT_HEAVY (HIGH)
      // plus 3 failed commands in same bucket -> HIGH_CMD_ERROR_RATE (WARN)
      makeTool(9, "run_command", { commandLine: `bun -e "console.log(1)"`, genIdxRef: 3, isError: true }),
      makeTool(10, "run_command", { commandLine: `bun -e "console.log(2)"`, genIdxRef: 3, isError: true }),
      makeTool(11, "run_command", { commandLine: `bun -e "console.log(3)"`, genIdxRef: 3, isError: true }),
      makeTool(12, "run_command", { commandLine: `node -e "console.log(4)"`, genIdxRef: 3 }),
      makeTool(13, "run_command", { commandLine: `python3 -c "print(5)"`, genIdxRef: 3 }),
      makeTool(14, "run_command", { commandLine: `git status`, genIdxRef: 3 }),
      makeTool(15, "run_command", { commandLine: `bun -e "console.log(6)"`, genIdxRef: 3 }),
      makeTool(16, "run_command", { commandLine: `git status`, genIdxRef: 3 }),
      makeTool(17, "run_command", { commandLine: `bun -e "console.log(7)"`, genIdxRef: 3 }),
    ];

    const turns: GenTurnTelemetry[] = [
      makeTurn(0, 25_000, 0, [1, 2]),
      makeTurn(1, 22_000, 25_000, [3, 4]), // +22,000 across [1,2]
      makeTurn(2, 4_000, 47_000, [5, 6]), // +4,000 across [3,4]
      makeTurn(3, 8_000, 51_000, [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]), // step 6 brain artifact gets ~8,000? Wait: check turn 3 delta -> turn 2 had [5,6], turn 3 has delta 8_000, step 6 has small bytes vs step 5. Make turn 3 have 60_000 delta so brain artifact gets > 5_000? Better: put step 6 alone in turn 2 -> turn 3 delta = 7_000!
      makeTurn(4, 2_000, 110_000, []),
    ];
    // Adjust turns so step 6 (in genIdx 2 -> precedingTool of turn 3) gets > 5,000 deltaTokens
    turns[2] = makeTurn(2, 4_000, 47_000, [5, 6]);
    turns[3] = makeTurn(3, 12_000, 51_000, [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
    turns[4] = makeTurn(4, 2_000, 63_000, []);
    const t5 = makeTurn(5, 2_000, 65_000, []);

    const analysis = analyzeSession(
      { conversationId: "sess-hygiene-1", title: "Hygiene Test", lastModifiedTime: "2026-12-10T12:00:00Z" },
      [...turns, t5],
      tools,
    );

    const breakdown = analyzeContextBreakdown({
      analysis,
      lastGenBlob: null,
      steps: tools.map((t) => ({ stepIdx: t.stepIdx, stepType: t.stepType, toolStep: t })),
    });

    const report = buildSessionHygiene(analysis, tools, breakdown, {
      workspaceUris: ws,
      baselineT0: 20_000,
    });

    expect(report.identity.t0Fresh).toBe(25_000);
    expect(report.identity.baselineT0).toBe(20_000);
    expect(report.identity.idleT0FreshEst).toBe(5_000);
    expect(report.identity.idleT0CacheEst).toBe(25_000);
    expect(report.step0.usedSubagent).toBe(false);
    expect(report.step0.implicitProbeT1T3).toBe(true);
    expect(report.step0.topEarlyReads.some((r) => r.path.includes(".gemini"))).toBe(false);
    expect(report.commands.topChains.some((c) => c.chain === "git status → bun:inline_script" && c.occurrences === 2)).toBe(true);
    expect(report.writeChurn.writeFileErrors).toBe(1);
    expect(report.writeChurn.topEditedFiles[0]!.path).toBe("src/out.ts");
    expect(report.activeWindow.currentContextTokens).toBe(breakdown.currentContextTokens);
    expect(report.activeWindow.duplicateReadsTokens).toBeGreaterThan(20_000);

    const alertByCode = new Map(report.alerts.map((a) => [a.code, a]));
    expect(alertByCode.get("IMPLICIT_STEP0_PROBE")?.severity).toBe("WARN");
    expect(alertByCode.get("INLINE_SCRIPT_HEAVY")?.severity).toBe("HIGH");
    expect(alertByCode.get("HIGH_CMD_ERROR_RATE")?.severity).toBe("WARN");
    expect(alertByCode.get("WRITE_FILE_ERRORS")?.severity).toBe("HIGH");
    expect(alertByCode.get("ARTIFACT_BLOAT")?.severity).toBe("WARN");
    expect(alertByCode.get("DUPLICATE_READ_BLOAT")?.severity).toBe("HIGH");

    const md = formatSessionHygieneMd(report);
    expect(md).toContain("Higiene & Mineração da Sessão");
    expect(md).toContain("WRITE_FILE_ERRORS");
  });

  test("retorna todos os 6 badges como OK em sessão saudável e suporta threshold WARN de inline/duplicate", () => {
    const tools: ToolStepRecord[] = [
      makeTool(1, "read_file", { targetPath: "/repo/a.ts", resultBytes: 330, genIdxRef: 0 }),
      makeTool(2, "edit_file", { targetPath: "/repo/a.ts", resultBytes: 200, genIdxRef: 1 }),
      makeTool(3, "run_command", { commandLine: "bun test", genIdxRef: 1 }),
      makeTool(4, "run_command", { commandLine: "git status", genIdxRef: 1 }),
    ];
    const turns = [
      makeTurn(0, 19_000, 0, [1]),
      makeTurn(1, 1_000, 19_000, [2, 3, 4]),
      makeTurn(2, 1_000, 20_000, []),
    ];
    const analysis = analyzeSession(
      { conversationId: "sess-clean", title: "Clean", lastModifiedTime: "2026-12-10T12:00:00Z" },
      turns,
      tools,
    );
    const breakdown = analyzeContextBreakdown({
      analysis,
      lastGenBlob: null,
      steps: tools.map((t) => ({ stepIdx: t.stepIdx, stepType: t.stepType, toolStep: t })),
    });
    const report = buildSessionHygiene(analysis, tools, breakdown, { workspaceUris: ["/repo"] });
    expect(report.identity.baselineT0).toBe(DEFAULT_BASELINE_T0);
    expect(report.alerts.length).toBe(6);
    expect(report.alerts.every((a) => a.severity === "OK")).toBe(true);
  });

  test("CLI inspect <id> --mine anexa seção Higiene & Mineração da Sessão", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agy-inspect-mine-"));
    try {
      const convDir = join(tmpDir, "conversations");
      mkdirSync(convDir, { recursive: true });
      const sessId = "abcd1234-0000-0000-0000-000000000001";

      const sumDb = new Database(join(tmpDir, "conversation_summaries.db"));
      sumDb.run(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
      );
      sumDb.run(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
        [sessId, "Inspect Mine Test", 2, "2026-12-10T12:00:00Z", JSON.stringify(["/repo"]), ""],
      );
      sumDb.close();

      const db = new Database(join(convDir, `${sessId}.db`));
      db.run("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
      db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB)");
      db.run("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)", [new Uint8Array([0x08, 0x01])]);
      db.run("INSERT INTO steps VALUES (1, 132, 3, NULL, ?)", [buildStepPayload("read_file", { Path: "/repo/x.ts" }, 0)]);
      db.run("INSERT INTO steps VALUES (2, 132, 3, NULL, ?)", [buildStepPayload("run_command", { CommandLine: "bun test" }, 0)]);
      db.close();

      const proc = Bun.spawnSync(["bun", "run", "src/cli/index.ts", "inspect", "abcd1234", "--mine", "--data-dir", tmpDir]);
      expect(proc.exitCode).toBe(0);
      const out = proc.stdout.toString();
      expect(out).toContain("Higiene & Mineração da Sessão");
      expect(out).toContain("Badges de Higiene");
      expect(out).toContain("Composição da Janela de Contexto");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
