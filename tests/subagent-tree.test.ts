import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSession } from "../src/core/analyzer.ts";
import { parseGenMetadata, type GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { minePatterns, type MineSessionInput } from "../src/core/mine.ts";
import { extractStepWindowStats, parseToolStep, type ToolStepRecord } from "../src/core/steps.ts";
import { buildSubagentTree } from "../src/core/subagent-tree.ts";
import { formatSessionInspectMd } from "../src/cli/formatters.ts";
import { formatSubagentTreeMd } from "../src/cli/subagent-formatter.ts";
import { loadChildSessionSummaries } from "../src/storage/bun-sqlite.ts";
import type { SessionSummary } from "../src/storage/driver.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agy-subagent-tree-test-"));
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
  return fBytes(field, [...new TextEncoder().encode(s)]);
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
  modelEnum?: string;
}): Uint8Array {
  const usage = [
    ...(opts.fresh ? fVarint(2, opts.fresh) : []),
    ...(opts.out ? fVarint(3, opts.out) : []),
    ...(opts.cache ? fVarint(5, opts.cache) : []),
  ];
  const inner: number[] = [...fBytes(4, usage)];
  if (opts.modelId) inner.push(...fStr(19, opts.modelId));
  if (opts.modelLabel) inner.push(...fStr(21, opts.modelLabel));
  if (opts.modelEnum) inner.push(...fBytes(20, [...fStr(1, "model_enum"), ...fStr(2, opts.modelEnum)]));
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
  const meta = [
    ...fBytes(1, encodeTimestampMsg(createdAtMs)),
    ...fBytes(8, encodeTimestampMsg(completedAtMs)),
  ];
  return new Uint8Array(fBytes(5, meta));
}

function makeTurn(overrides: Partial<GenTurnTelemetry> & { genIdx: number }): GenTurnTelemetry {
  const fresh = overrides.freshInputTokens ?? 10_000;
  const cache = overrides.cacheReadTokens ?? 0;
  return {
    stepIndices: [1],
    modelId: "gemini-3.8-flash",
    modelLabel: "Gemini 3.8 Flash (Medium)",
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: 200,
    thinkingTokens: 100,
    replyTokens: 100,
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
    latencyMs: 800,
    ttftMs: 200,
    ...overrides,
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
    target: toolName,
    argsBytes: 40,
    resultBytes: 200,
    payloadBytes: 300,
    spilledToDisk: false,
    createdAtMs: 1_700_000_000_000 + stepIdx * 1000,
    completedAtMs: 1_700_000_000_500 + stepIdx * 1000,
    genIdxRef: 0,
    ...opts,
  };
}

function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    conversationId: id,
    title: `Session ${id.slice(0, 8)}`,
    stepCount: 2,
    lastModifiedTime: "2026-12-17T15:00:00Z",
    workspaceUris: ["file:///repo/app"],
    parentConversationId: "",
    ...overrides,
  };
}

describe("subagent-tree, model telemetry & 0-turn edge cases", () => {
  test("extrai modelId/models/primaryModel e trata tentativa abortada de 0 tokens como 0 turnos", () => {
    const g0 = parseGenMetadata(
      0,
      encodeGenBlob({
        modelId: "gemini-3.8-flash",
        modelLabel: "Gemini 3.8 Flash (Medium)",
        fresh: 12_000,
        out: 300,
        stepIndices: [1],
        subagentType: "research",
        modelEnum: "MODEL_PLACEHOLDER_M319",
      }),
    );
    const g1 = parseGenMetadata(
      1,
      encodeGenBlob({
        modelId: "gemini-4-hydrogen",
        modelLabel: "Gemini 4 Hydrogen (High)",
        fresh: 3_000,
        cache: 12_000,
        out: 400,
        stepIndices: [2],
      }),
    );
    const g2 = parseGenMetadata(
      2,
      encodeGenBlob({
        modelId: "gemini-3.8-flash",
        modelLabel: "Gemini 3.8 Flash (Medium)",
        fresh: 2_000,
        cache: 15_000,
        out: 150,
        stepIndices: [3],
      }),
    );
    expect(g0.modelId).toBe("gemini-3.8-flash");
    expect(g0.subagentType).toBe("research");
    expect(g0.modelEnum).toBe("MODEL_PLACEHOLDER_M319");

    const multi = analyzeSession(
      { conversationId: "multi-1", title: "Multi", lastModifiedTime: "2026-12-17T15:00:00Z" },
      [g0, g1, g2],
      [],
    );
    expect(multi.turnCount).toBe(3);
    expect(multi.models).toEqual(["Gemini 3.8 Flash (Medium)", "Gemini 4 Hydrogen (High)"]);
    expect(multi.primaryModel).toBe("Gemini 3.8 Flash (Medium)");
    expect(multi.turns[0]!.modelId).toBe("gemini-3.8-flash");
    expect(multi.turns[1]!.modelId).toBe("gemini-4-hydrogen");

    // Tentativa abortada (como 64a2d3c8: g0 com 0 tokens + step_type 17)
    const abortedG0 = parseGenMetadata(
      0,
      encodeGenBlob({ modelLabel: "Gemini 4 Argon (High)", fresh: 0, cache: 0, out: 0, stepIndices: [] }),
    );
    const zeroAnalysis = analyzeSession(
      { conversationId: "zero-1", title: "", lastModifiedTime: "2026-12-17T14:59:33Z" },
      [abortedG0],
      [],
    );
    expect(zeroAnalysis.turnCount).toBe(0);
    expect(zeroAnalysis.models).toEqual([]);
    expect(zeroAnalysis.primaryModel).toBeNull();
    expect(formatSessionInspectMd(zeroAnalysis)).toContain("| Modelo | — (0 turns) |");
  });

  test("extractStepWindowStats captura timestamps e erros em steps não-132 (ex.: step_type 17)", () => {
    const t0 = 1_797_519_573_225;
    const stats = extractStepWindowStats([
      { stepType: 101, status: 3, hasError: false, payload: encodeEnvelopeOnlyPayload(t0, t0 + 5) },
      { stepType: 17, status: 3, hasError: false, payload: encodeEnvelopeOnlyPayload(t0 + 400, t0 + 433) },
    ]);
    expect(stats.startedAtMs).toBe(t0);
    expect(stats.endedAtMs).toBe(t0 + 433);
    expect(stats.stepErrorCount).toBe(1);
  });

  test("buildSubagentTree ordena filhos cronologicamente, computa contadores e fecha Rollup exato", () => {
    const tBase = 1_797_519_560_000;
    const parentSummary = makeSummary("parent-0000-0000", { title: "Root Run" });
    const parentAnalysis = analyzeSession(
      { conversationId: parentSummary.conversationId, title: parentSummary.title, lastModifiedTime: parentSummary.lastModifiedTime },
      [
        makeTurn({ genIdx: 0, modelId: "gemini-4-hydrogen", modelLabel: "Gemini 4 Hydrogen (High)", freshInputTokens: 25_000, cacheReadTokens: 0 }),
        makeTurn({ genIdx: 1, modelId: "gemini-4-hydrogen", modelLabel: "Gemini 4 Hydrogen (High)", freshInputTokens: 3_000, cacheReadTokens: 25_000 }),
      ],
      [makeTool(1, "invoke_subagent"), makeTool(2, "invoke_subagent")],
    );

    const childLateSummary = makeSummary("child-late-2222", {
      title: "(sem título)",
      parentConversationId: parentSummary.conversationId,
      agentName: "probe_worker_rw_mcp",
    });
    const childLateTools = [
      makeTool(2, "call_mcp_tool"),
      makeTool(4, "edit_file", { targetPath: "a.ts" }),
      makeTool(6, "write_file", { targetPath: "b.ts" }),
      makeTool(8, "run_command", { commandLine: "bun test", isError: true, hasError: true }),
    ];
    const childLateAnalysis = analyzeSession(
      { conversationId: childLateSummary.conversationId, title: childLateSummary.title, lastModifiedTime: childLateSummary.lastModifiedTime },
      [makeTurn({ genIdx: 0, modelId: "gemini-3.8-flash", modelLabel: "Gemini 3.8 Flash (Medium)", freshInputTokens: 15_000, cacheReadTokens: 0 })],
      childLateTools,
    );

    const childFailSummary = makeSummary("child-fail-1111", {
      title: "(sem título)",
      parentConversationId: parentSummary.conversationId,
      agentName: "research",
    });
    const childFailAnalysis = analyzeSession(
      { conversationId: childFailSummary.conversationId, title: childFailSummary.title, lastModifiedTime: childFailSummary.lastModifiedTime },
      [],
      [],
    );

    const tree = buildSubagentTree(
      {
        summary: parentSummary,
        analysis: parentAnalysis,
        toolSteps: [makeTool(1, "invoke_subagent"), makeTool(2, "invoke_subagent")],
        startedAtMs: tBase,
        endedAtMs: tBase + 30_000,
      },
      [
        {
          summary: childLateSummary,
          analysis: childLateAnalysis,
          toolSteps: childLateTools,
          startedAtMs: tBase + 10_000,
          endedAtMs: tBase + 20_000,
          stepErrorCount: 1,
          subagentType: "probe_worker_rw_mcp",
        },
        {
          summary: childFailSummary,
          analysis: childFailAnalysis,
          toolSteps: [],
          startedAtMs: tBase + 2_000,
          endedAtMs: tBase + 2_400,
          stepErrorCount: 1,
          subagentType: "research",
        },
      ],
    );

    expect(tree.nodes.map((n) => n.shortId)).toEqual(["parent-0", "child-fa", "child-la"]);
    expect(tree.nodes[1]!.statusNote).toBe("0 turns / failed");
    expect(tree.nodes[1]!.primaryModel).toBeNull();
    expect(tree.nodes[2]!.title).toBe("[probe_worker_rw_mcp]");
    expect(tree.nodes[2]!.mcpCalls).toBe(1);
    expect(tree.nodes[2]!.writeCalls).toBe(2);
    expect(tree.nodes[2]!.shellCalls).toBe(1);
    expect(tree.nodes[2]!.errorCount).toBe(1);

    expect(tree.rollup).toEqual({
      subagentCount: 2,
      zeroTurnCount: 1,
      parentPeakContextTokens: 28_000,
      maxChildPeakContextTokens: 15_000,
      childrenFreshInput: 15_000,
      childrenCacheRead: 0,
      childrenOutput: 200,
      childrenThinking: 100,
      childrenReply: 100,
      combinedTurns: 3,
      combinedFreshInput: 43_000,
      combinedCacheRead: 25_000,
      combinedOutput: 600,
      combinedThinking: 300,
      combinedReply: 300,
      combinedMcpCalls: 1,
      combinedWriteCalls: 2,
      combinedShellCalls: 1,
      combinedErrors: 2,
    });

    const md = formatSubagentTreeMd(tree);
    expect(md).toContain("## Árvore de Subagentes & Rollup");
    expect(md).toContain("| **Rollup (Pai + 2 Filhos)** |");
    expect(md).toContain("**Pai 28,000** (Max Filho 15,000)");
    expect(md).toContain("**Somente Filhos:** **15,000** Fresh In, **0** Cache Read");
    expect(md).toContain("— (0 turns)");

    // Caso com 0 filhos: recorte exclusivo dos filhos deve ser 0 / 0
    const solo = buildSubagentTree({ summary: parentSummary, analysis: parentAnalysis, toolSteps: [] }, []);
    expect(solo.rollup.childrenFreshInput).toBe(0);
    expect(solo.rollup.childrenCacheRead).toBe(0);
    expect(solo.rollup.combinedFreshInput).toBe(parentAnalysis.totalFreshInput);
    expect(solo.rollup.combinedCacheRead).toBe(parentAnalysis.totalCacheRead);
  });

  test("mine --sessions nunca descarta subagentes explícitos nem falha em 0 turnos", () => {
    const sub1 = makeSummary("e6468cf1-0000", { parentConversationId: "b811b236-0000", agentName: "research" });
    const sub0 = makeSummary("64a2d3c8-0000", { parentConversationId: "b811b236-0000", agentName: "research", title: "(sem título)" });

    const input1: MineSessionInput = {
      summary: sub1,
      analysis: analyzeSession(
        { conversationId: sub1.conversationId, title: sub1.title, lastModifiedTime: sub1.lastModifiedTime },
        [makeTurn({ genIdx: 0, modelId: "gemini-3.1-flash-lite", modelLabel: "Gemini 3.1 Flash Lite", freshInputTokens: 13_357, cacheReadTokens: 0 })],
        [],
      ),
      toolSteps: [],
    };
    const input0: MineSessionInput = {
      summary: sub0,
      analysis: analyzeSession(
        { conversationId: sub0.conversationId, title: sub0.title, lastModifiedTime: sub0.lastModifiedTime },
        [],
        [],
      ),
      toolSteps: [],
      stepErrorCount: 1,
    };

    const report = minePatterns([input1, input0], {
      sessionIds: ["e6468cf1", "64a2d3c8"],
      includeSubagents: false,
    });

    expect(report.header.subagentsIgnored).toBe(0);
    expect(report.header.discardedLowTurns).toBe(0);
    expect(report.header.validSessions).toBe(2);
    expect(report.sessionScores.find((s) => s.conversationId === sub1.conversationId)?.primaryModel).toBe(
      "Gemini 3.1 Flash Lite",
    );
    expect(report.sessionScores.find((s) => s.conversationId === sub0.conversationId)?.primaryModel).toBeNull();
  });

  test("CLI inspect --subagents e mine --sessions --with-subagents operam via snapshot WAL sobre SQLite", () => {
    const dataDir = makeTempDir();
    const convDir = join(dataDir, "conversations");
    mkdirSync(convDir, { recursive: true });

    const parentId = "b811b236-1111-2222-3333-444444444444";
    const childOkId = "f7cb32e9-1111-2222-3333-444444444444";
    const childZeroId = "64a2d3c8-1111-2222-3333-444444444444";

    const sumDb = new Database(join(dataDir, "conversation_summaries.db"));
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
    sumDb
      .query("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(parentId, "Parent Session", 3, "2026-12-17T15:00:20Z", '["file:///repo/app"]', "", "");
    sumDb
      .query("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(childOkId, "", 2, "2026-12-17T15:00:10Z", '["file:///repo/app"]', parentId, "research");
    sumDb
      .query("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(childZeroId, "", 2, "2026-12-17T15:00:05Z", '["file:///repo/app"]', parentId, "research");
    sumDb.close();

    const t0 = 1_797_519_560_000;
    const pDb = new Database(join(convDir, `${parentId}.db`));
    pDb.exec("PRAGMA journal_mode = WAL;");
    pDb.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);");
    pDb.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
      encodeGenBlob({ modelId: "gemini-4-hydrogen", modelLabel: "Gemini 4 Hydrogen (High)", fresh: 25_000, out: 500, stepIndices: [1] }),
    );
    pDb.query("INSERT INTO steps VALUES (1, 132, 3, NULL, ?)").run(
      encodeToolPayload("invoke_subagent", { Role: "research" }, t0, t0 + 1000, 0),
    );
    pDb.close();

    const okDb = new Database(join(convDir, `${childOkId}.db`));
    okDb.exec("PRAGMA journal_mode = WAL;");
    okDb.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);");
    okDb.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
      encodeGenBlob({ modelId: "gemini-3.8-flash", modelLabel: "Gemini 3.8 Flash (Medium)", fresh: 13_355, out: 427, stepIndices: [1], subagentType: "research" }),
    );
    okDb.query("INSERT INTO steps VALUES (1, 132, 3, NULL, ?)").run(
      encodeToolPayload("write_file", { Path: "/repo/app/out.ts" }, t0 + 5000, t0 + 9000, 0),
    );
    okDb.close();

    const zDb = new Database(join(convDir, `${childZeroId}.db`));
    zDb.exec("PRAGMA journal_mode = WAL;");
    zDb.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB);");
    zDb.query("INSERT INTO gen_metadata VALUES (0, ?)").run(
      encodeGenBlob({ modelLabel: "Gemini 4 Argon (High)", fresh: 0, cache: 0, out: 0, stepIndices: [], subagentType: "research" }),
    );
    zDb.query("INSERT INTO steps VALUES (0, 101, 3, NULL, ?)").run(encodeEnvelopeOnlyPayload(t0 + 1000, t0 + 1010));
    zDb.query("INSERT INTO steps VALUES (1, 17, 3, NULL, ?)").run(encodeEnvelopeOnlyPayload(t0 + 1200, t0 + 1400));
    zDb.close();

    const children = loadChildSessionSummaries(join(dataDir, "conversation_summaries.db"), "b811b236");
    expect(children.map((c) => c.conversationId)).toEqual([childZeroId, childOkId]);

    const inspectProc = Bun.spawnSync(
      ["bun", "run", "src/cli/index.ts", "inspect", "b811b236", "--tree", "--mine", "--format", "json", "--data-dir", dataDir],
      { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );
    expect(inspectProc.exitCode).toBe(0);
    const inspectJson = JSON.parse(new TextDecoder().decode(inspectProc.stdout));
    expect(inspectJson.primaryModel).toBe("Gemini 4 Hydrogen (High)");
    expect(inspectJson.sessionHygiene).toBeDefined();
    expect(inspectJson.subagentTree.rollup.subagentCount).toBe(2);
    expect(inspectJson.subagentTree.rollup.zeroTurnCount).toBe(1);
    expect(inspectJson.subagentTree.rollup.childrenFreshInput).toBe(13_355);
    expect(inspectJson.subagentTree.rollup.childrenCacheRead).toBe(0);
    expect(inspectJson.subagentTree.rollup.combinedWriteCalls).toBe(1);
    expect(inspectJson.subagentTree.rollup.combinedErrors).toBe(1);

    const mineProc = Bun.spawnSync(
      ["bun", "run", "src/cli/index.ts", "mine", "--sessions", "b811b236", "--with-subagents", "--data-dir", dataDir],
      { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" },
    );
    expect(mineProc.exitCode).toBe(0);
    const mineMd = new TextDecoder().decode(mineProc.stdout);
    expect(mineMd).toContain("| `b811b236` Parent Session |");
    expect(mineMd).toContain("| ↳ `f7cb32e9` [research] |");
    expect(mineMd).toContain("| ↳ `64a2d3c8` [research] |");
    expect(mineMd).toContain("— (0 turns)");
    expect(mineMd).toContain("## Árvore de Subagentes & Rollup");
  });
});
