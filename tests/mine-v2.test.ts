import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSession } from "../src/core/analyzer.ts";
import { analyzeContextBreakdown } from "../src/core/context-breakdown.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { DEFAULT_BASELINE_T0, minePatterns, type MineSessionInput } from "../src/core/mine.ts";
import { normalizeCommandLine } from "../src/core/mine-command.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";
import { executeMineReport, formatMineReportMd, loadMineSessionInput } from "../src/cli/mine-formatter.ts";
import type { SessionSummary } from "../src/storage/driver.ts";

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

function buildStepPayload(toolName: string, argsObj: Record<string, unknown>, resultText = "ok", genIdxRef = 0): Uint8Array {
  const call = [...fStr(1, "call_1"), ...fStr(2, toolName), ...fStr(3, JSON.stringify(argsObj))];
  const meta = [...fBytes(4, call), ...fBytes(20, fVarint(3, genIdxRef))];
  const exec = fBytes(2, fStr(1, resultText));
  return new Uint8Array([...fBytes(5, meta), ...fBytes(140, exec)]);
}

function makeTurn(genIdx: number, fresh: number, cache: number, stepIndices: number[]): GenTurnTelemetry {
  return {
    genIdx,
    stepIndices,
    modelId: "gemini-4-neon",
    modelLabel: "Gemini 4 Neon",
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: 150,
    thinkingTokens: 80,
    replyTokens: 70,
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
    latencyMs: 900,
    ttftMs: 250,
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
    argsBytes: 50,
    resultBytes: 1000,
    payloadBytes: 1200,
    spilledToDisk: false,
    createdAtMs: 1_700_000_000_000 + stepIdx * 1000,
    completedAtMs: 1_700_000_000_500 + stepIdx * 1000,
    genIdxRef: null,
    ...opts,
  };
}

function makeSession(
  id: string,
  workspaceUris: string[],
  turns: GenTurnTelemetry[],
  toolSteps: ToolStepRecord[],
  overrides: Partial<SessionSummary> = {},
): MineSessionInput {
  const summary: SessionSummary = {
    conversationId: id,
    title: `Session ${id}`,
    stepCount: toolSteps.length,
    lastModifiedTime: "2026-12-08T12:00:00Z",
    workspaceUris,
    parentConversationId: "",
    ...overrides,
  };
  const analysis = analyzeSession(
    { conversationId: summary.conversationId, title: summary.title, lastModifiedTime: summary.lastModifiedTime },
    turns,
    toolSteps,
  );
  return { summary, analysis, toolSteps };
}

describe("mine v2 filters, baseline T0, --sessions & Table 5", () => {
  test("usa DEFAULT_BASELINE_T0 (19_822) quando N_no_ws < 3 e aplica escopo em Subagentes ignorados", () => {
    const nowMs = Date.parse("2026-12-10T12:00:00Z");
    const ws = ["C:/Repo/Beta"];
    const noWsSmall = makeSession(
      "nows-small",
      [],
      Array.from({ length: 5 }, (_, i) => makeTurn(i, 12_000, i * 1_000, [])),
      [],
      { lastModifiedTime: "2026-12-10T10:00:00Z" },
    );
    const noWsBelow10k = makeSession(
      "nows-tiny",
      [],
      Array.from({ length: 5 }, (_, i) => makeTurn(i, 5_000, i * 1_000, [])),
      [],
      { lastModifiedTime: "2026-12-10T10:00:00Z" },
    );
    const oldSub = makeSession(
      "sub-old",
      ws,
      Array.from({ length: 5 }, (_, i) => makeTurn(i, 20_000, i * 1_000, [])),
      [],
      { parentConversationId: "p1", lastModifiedTime: "2026-11-01T10:00:00Z" },
    );
    const recentSubOtherWs = makeSession(
      "sub-other",
      ["C:/Repo/Gamma"],
      Array.from({ length: 5 }, (_, i) => makeTurn(i, 20_000, i * 1_000, [])),
      [],
      { parentConversationId: "p2", lastModifiedTime: "2026-12-10T11:00:00Z" },
    );
    const recentSubBeta = makeSession(
      "sub-beta",
      ws,
      Array.from({ length: 5 }, (_, i) => makeTurn(i, 20_000, i * 1_000, [])),
      [],
      { parentConversationId: "p3", lastModifiedTime: "2026-12-10T11:00:00Z" },
    );
    const rootBeta = makeSession(
      "root-beta",
      ws,
      Array.from({ length: 5 }, (_, i) => makeTurn(i, 25_000, i * 1_000, [])),
      [],
      { lastModifiedTime: "2026-12-10T11:30:00Z" },
    );

    const report = minePatterns([noWsSmall, noWsBelow10k, oldSub, recentSubOtherWs, recentSubBeta, rootBeta], {
      workspaceFilter: "Beta",
      days: 1,
      nowMs,
      minTurns: 5,
    });

    expect(report.header.baselineT0).toBe(DEFAULT_BASELINE_T0);
    expect(report.header.baselineT0).toBe(19_822);
    expect(report.header.subagentsIgnored).toBe(1);
    expect(report.header.validSessions).toBe(1);
  });

  test("--sessions aceita prefixo de 8 chars, ignora --days/--min-turns, ajusta pisos e alinha Tabela 5 com analyzeContextBreakdown", () => {
    const ws = ["C:/Repo/Alpha"];
    const tools: ToolStepRecord[] = [
      makeTool(1, "read_file", { targetPath: "C:\\Repo\\Alpha\\src\\dup.ts", resultBytes: 6600, genIdxRef: 0 }),
      makeTool(2, "read_file", { targetPath: "C:\\Repo\\Alpha\\src\\dup.ts", resultBytes: 6600, genIdxRef: 1 }),
      makeTool(3, "edit_file", { targetPath: "C:\\Repo\\Alpha\\src\\a.ts", genIdxRef: 1 }),
      makeTool(4, "write_file", { targetPath: "C:\\Repo\\Alpha\\src\\b.ts", genIdxRef: 1 }),
      makeTool(5, "run_command", { commandLine: "git status", genIdxRef: 1 }),
      makeTool(6, "run_command", { commandLine: "bun test", genIdxRef: 1 }),
      makeTool(7, "run_command", { commandLine: "git status", genIdxRef: 1 }),
      makeTool(8, "run_command", { commandLine: "bun test", genIdxRef: 1 }),
    ];
    const turns = [makeTurn(0, 20_000, 0, [1]), makeTurn(1, 2_000, 22_000, [2, 3, 4, 5, 6, 7, 8])];
    const targetId = "31027456-aaaa-bbbb-cccc-1234567890ab";
    const sTarget = makeSession(targetId, ws, turns, tools, { lastModifiedTime: "2026-01-01T00:00:00Z" });
    const other = makeSession("99999999-aaaa-bbbb-cccc-1234567890ab", ws, turns, tools);

    const expectedBreakdown = analyzeContextBreakdown({
      analysis: sTarget.analysis,
      lastGenBlob: null,
      steps: tools.map((t) => ({ stepIdx: t.stepIdx, stepType: t.stepType, toolStep: t })),
    });

    const report = minePatterns([sTarget, other], {
      sessionIds: ["31027456"],
      days: 1,
      minTurns: 10,
      nowMs: Date.parse("2026-12-10T00:00:00Z"),
    });

    expect(report.header.validSessions).toBe(1);
    expect(report.header.discardedLowTurns).toBe(0);
    expect(report.chainMinSessionsThreshold).toBe(1);
    expect(report.coEditMinSessionsThreshold).toBe(1);
    expect(report.topCommandChains.some((c) => c.chain === "git status → bun test (full)" && c.occurrences === 2)).toBe(true);
    expect(report.coEditedPairs.length).toBe(1);

    const row = report.sessionScores[0]!;
    const uniqCat = expectedBreakdown.dynamicCategories.find((c) => c.category === "File Reads (Unique)")!;
    const dupCat = expectedBreakdown.dynamicCategories.find((c) => c.category === "File Reads (Duplicate)")!;
    expect(row.currentContextTokens).toBe(expectedBreakdown.currentContextTokens);
    expect(row.uniqueReadsCount).toBe(uniqCat.count);
    expect(row.uniqueReadsTokens).toBe(uniqCat.tokens);
    expect(row.duplicateReadsCount).toBe(dupCat.count);
    expect(row.duplicateReadsTokens).toBe(dupCat.tokens);
    expect(row.topDuplicatePath).toBe("src/dup.ts");
    expect(row.topDuplicateReads).toBe(expectedBreakdown.topDuplicateFiles[0]!.reads);
    expect(row.topDuplicateReads).toBe(2);
    expect(row.topDuplicateTokens).toBe(expectedBreakdown.topDuplicateFiles[0]!.duplicateTokens);
    expect(row.primaryModel).toBe("Gemini 4 Neon");
    const md = formatMineReportMd(report);
    expect(md).toContain("| Session | Workspace | Perfil | Modelo | Turnos |");
    expect(md).toContain("| Gemini 4 Neon |");
    expect(md).toContain("`src/dup.ts` (2x ·");
  });

  test("prioriza bun -e / node -e / python -c dentro de here-strings PowerShell @'...'@ sobre ps:inline_script", () => {
    const ws = ["c:/Repo/Alpha"];
    expect(
      normalizeCommandLine(
        `powershell -NoProfile -Command "$code = @'\nconsole.log(1);\n'@\nbun -e $code"`,
        ws,
      ),
    ).toBe("bun:inline_script");
    expect(
      normalizeCommandLine(
        `$res = & "C:\\Users\\bruno\\.bun\\bin\\bun.exe" -e @'\nconst x = 1;\nconsole.log(x);\n'@`,
        ws,
      ),
    ).toBe("bun:inline_script");
    expect(
      normalizeCommandLine(
        `@'\nconst x = 1;\n'@ | & bun -`,
        ws,
      ),
    ).toBe("bun:inline_script");
    expect(
      normalizeCommandLine(
        `powershell -NoProfile -Command "@'\nconsole.log(1);\n'@ | node -e \\"console.log(0)\\""`,
        ws,
      ),
    ).toBe("node:inline_script");
    expect(
      normalizeCommandLine(
        `$py = @'\nprint("ok")\n'@\npython3 -c $py`,
        ws,
      ),
    ).toBe("py:inline_script");
  });

  test("executeMineReport com --sessions carrega apenas o .db correspondente e mine --help sai com código 0", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "agy-mine-test-"));
    try {
      const convDir = join(tmpDir, "conversations");
      mkdirSync(convDir, { recursive: true });

      const id1 = "31027456-1111-2222-3333-444444444444";
      const id2 = "8948d6a0-1111-2222-3333-444444444444";
      for (const id of [id1, id2]) {
        const db = new Database(join(convDir, `${id}.db`));
        db.run("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)");
        db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB)");
        db.run("INSERT INTO gen_metadata (idx, data) VALUES (0, ?)", [new Uint8Array([0x08, 0x01])]);
        db.run("INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (1, 132, 3, NULL, ?)", [
          buildStepPayload("read_file", { Path: "/repo/a.ts" }, "content", 0),
        ]);
        db.close();
      }

      const summaries: SessionSummary[] = [
        { conversationId: id1, title: "Target One", stepCount: 1, lastModifiedTime: "2026-12-10T00:00:00Z", workspaceUris: ["/repo"], parentConversationId: "" },
        { conversationId: id2, title: "Other Two", stepCount: 1, lastModifiedTime: "2026-12-10T00:00:00Z", workspaceUris: ["/repo"], parentConversationId: "" },
      ];

      let scannedIds: string[] = [];
      const report = executeMineReport(
        convDir,
        summaries,
        { workspace: "all", minTurns: 5, includeSubagents: false, sessions: ["31027456"], format: "md" },
        (dir, matched) => {
          scannedIds = matched.map((m) => m.conversationId);
          const analyses = matched
            .map((m) => loadMineSessionInput(dir, m))
            .filter((x): x is MineSessionInput => x !== null);
          return { analyses, skippedEmpty: 0, skippedErrors: 0 };
        },
      );
      expect(scannedIds).toEqual([id1]);
      expect(report.header.validSessions).toBe(1);

      const helpProc = Bun.spawnSync(["bun", "run", "src/cli/index.ts", "mine", "--help", "--data-dir", "/nonexistent-dir"]);
      expect(helpProc.exitCode).toBe(0);
      const helpOut = helpProc.stdout.toString();
      expect(helpOut).toContain("--sessions");
      expect(helpOut).toContain("--baseline-t0");
      expect(helpOut).toContain("--domain-path");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
