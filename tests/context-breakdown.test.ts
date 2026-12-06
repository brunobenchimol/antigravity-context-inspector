import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatContextBreakdownMd } from "../src/cli/formatters.ts";
import { analyzeSession, type SessionAnalysis } from "../src/core/analyzer.ts";
import {
  analyzeContextBreakdown,
  normalizeReadPath,
  type ContextStepRef,
} from "../src/core/context-breakdown.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";
import { loadConversationRaw, loadLastGenBlob } from "../src/storage/bun-sqlite.ts";

const textEncoder = new TextEncoder();
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function encodeVarint(val: number | bigint): number[] {
  const out: number[] = [];
  let v = BigInt(val);
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function fVarint(field: number, val: number | bigint): number[] {
  return [...encodeVarint(field << 3), ...encodeVarint(val)];
}

function fBytes(field: number, bytes: Uint8Array | number[]): number[] {
  const arr = bytes instanceof Uint8Array ? [...bytes] : bytes;
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(arr.length), ...arr];
}

function fStr(field: number, str: string): number[] {
  return fBytes(field, textEncoder.encode(str));
}

function buildCtxCategory(id: number, name: string, tokens: number, itemCount: number): number[] {
  const bytes: number[] = [...fStr(1, name), ...fVarint(2, id), ...fVarint(3, 1), ...fVarint(4, tokens)];
  for (let i = 0; i < itemCount; i++) {
    bytes.push(...fBytes(5, [...fStr(1, `item_${i}`), ...fVarint(3, Math.floor(tokens / Math.max(1, itemCount)))]));
  }
  return bytes;
}

function buildToolCall(callId: string, toolName: string, argsJson: string, sigBytes?: number[]): number[] {
  const out = [...fStr(1, callId), ...fStr(2, toolName), ...fStr(3, argsJson)];
  if (sigBytes && sigBytes.length > 0) out.push(...fBytes(7, sigBytes));
  return out;
}

function buildSnapshotGenBlob(opts: {
  freshInput: number;
  cacheRead: number;
  estimatedContext: number;
  contextLimit: number;
  ctxCategories: Array<{ id: number; name: string; tokens: number; itemsCount: number }>;
  messages: number[][];
}): Uint8Array {
  const usage = [...fVarint(2, opts.freshInput), ...fVarint(5, opts.cacheRead)];
  const f3Payload = opts.ctxCategories.flatMap((c) =>
    fBytes(1, buildCtxCategory(c.id, c.name, c.tokens, c.itemsCount)),
  );
  const ctxInner = [
    ...fVarint(1, opts.estimatedContext),
    ...fBytes(3, f3Payload),
    ...fVarint(4, opts.contextLimit),
  ];
  const ctxOuter = fBytes(10, ctxInner);
  const inner = [
    ...opts.messages.flatMap((m) => fBytes(2, m)),
    ...fBytes(4, usage),
    ...fBytes(9, ctxOuter),
  ];
  return new Uint8Array(fBytes(1, inner));
}

function makeToolStep(
  stepIdx: number,
  toolName: string,
  target: string,
  callId: string,
  argsBytes = 40,
  resultBytes = 400,
  genIdxRef: number | null = null,
): ToolStepRecord {
  return {
    stepIdx,
    stepType: 132,
    status: 3,
    hasError: false,
    callId,
    toolName,
    target,
    argsBytes,
    resultBytes,
    payloadBytes: argsBytes + resultBytes + 500,
    spilledToDisk: false,
    createdAtMs: 1000 + stepIdx * 100,
    completedAtMs: 1050 + stepIdx * 100,
    genIdxRef,
  };
}

function makeBaseAnalysis(turns: GenTurnTelemetry[], tools: ToolStepRecord[]): SessionAnalysis {
  return analyzeSession(
    { conversationId: "abc12345-0000-0000-0000-000000000000", title: "Test Session", lastModifiedTime: "" },
    turns,
    tools,
  );
}

describe("context-breakdown engine", () => {
  test("decodifica ctxInner.f3 e inner.f2, detecta duplicatas e fecha exatamente em currentContextTokens", () => {
    const sig1 = new Array<number>(300).fill(0xaa);
    const messages: number[][] = [
      // step 0: user prompt (role=1)
      [...fVarint(2, 1), ...fStr(3, "Inspect files"), ...fVarint(4, 100)],
      // step 1: model calls read_file on a.ts and run_command (role=2)
      [
        ...fVarint(2, 2),
        ...fVarint(4, 500),
        ...fBytes(6, buildToolCall("c1", "read_file", '{"Path":"C:\\\\Repo\\\\src\\\\a.ts"}', sig1)),
        ...fBytes(6, buildToolCall("c2", "run_command", '{"CommandLine":"bun test"}')),
        ...fVarint(18, 1),
      ],
      // step 2: result of c1 (read_file a.ts -> unique)
      [...fVarint(2, 4), ...fStr(3, "a".repeat(2000)), ...fVarint(4, 600), ...fStr(7, "c1"), ...fVarint(18, 2)],
      // step 3: result of c2 (run_command)
      [...fVarint(2, 4), ...fStr(3, "ok".repeat(400)), ...fVarint(4, 250), ...fStr(7, "c2"), ...fVarint(18, 3)],
      // step 4: model calls read_file on a.ts AGAIN (normalized forward slashes) + write_file
      [
        ...fVarint(2, 2),
        ...fVarint(4, 400),
        ...fBytes(6, buildToolCall("c3", "read_file", '{"Path":"c:/Repo/src/a.ts"}')),
        ...fBytes(6, buildToolCall("c4", "write_file", '{"TargetFile":"out.ts","CodeContent":"..."}')),
        ...fVarint(18, 4),
      ],
      // step 5: result of c3 (read_file a.ts -> duplicate!)
      [...fVarint(2, 4), ...fStr(3, "a".repeat(2000)), ...fVarint(4, 600), ...fStr(7, "c3"), ...fVarint(18, 5)],
      // step 6: result of c4 (write_file)
      [...fVarint(2, 4), ...fStr(3, "OK"), ...fVarint(4, 10), ...fStr(7, "c4"), ...fVarint(18, 6)],
      // step 7: model calls read_file on b.ts twice + visible reply
      [
        ...fVarint(2, 2),
        ...fStr(3, "Done reviewing."),
        ...fVarint(4, 200),
        ...fBytes(6, buildToolCall("c5", "view_file", '{"AbsolutePath":"/repo/b.ts"}')),
        ...fBytes(6, buildToolCall("c6", "view_file", '{"AbsolutePath":"/repo/b.ts"}')),
        ...fVarint(18, 7),
      ],
      [...fVarint(2, 4), ...fStr(3, "b".repeat(500)), ...fVarint(4, 150), ...fStr(7, "c5"), ...fVarint(18, 8)],
      [...fVarint(2, 4), ...fStr(3, "b".repeat(500)), ...fVarint(4, 150), ...fStr(7, "c6"), ...fVarint(18, 9)],
      // step 10: system message step_type=101 (role=1)
      [...fVarint(2, 1), ...fStr(3, "<SYSTEM_MESSAGE>"), ...fVarint(4, 120), ...fVarint(18, 10)],
    ];

    const gN = buildSnapshotGenBlob({
      freshInput: 1037,
      cacheRead: 19_000,
      estimatedContext: 19_500,
      contextLimit: DEFAULT_CONTEXT_LIMIT,
      ctxCategories: [
        { id: 1, name: "System Prompt", tokens: 5_000, itemsCount: 9 },
        { id: 2, name: "Tools", tokens: 8_000, itemsCount: 20 },
        { id: 3, name: "Rules", tokens: 2_000, itemsCount: 1 },
        { id: 7, name: "Chat Messages", tokens: 3_080, itemsCount: messages.length },
      ],
      messages,
    });

    const toolSteps: ToolStepRecord[] = [
      makeToolStep(2, "read_file", "C:\\Repo\\src\\a.ts", "c1"),
      makeToolStep(3, "run_command", "bun test", "c2"),
      makeToolStep(5, "read_file", "c:/Repo/src/a.ts", "c3"),
      makeToolStep(6, "write_file", "out.ts", "c4"),
      makeToolStep(8, "view_file", "/repo/b.ts", "c5"),
      makeToolStep(9, "view_file", "/repo/b.ts", "c6"),
    ];

    const steps: ContextStepRef[] = [
      { stepIdx: 0, stepType: 14, toolStep: null },
      ...toolSteps.map((ts) => ({ stepIdx: ts.stepIdx, stepType: 132, toolStep: ts })),
      { stepIdx: 10, stepType: 101, toolStep: null },
    ];

    const turns: GenTurnTelemetry[] = [
      {
        genIdx: 0,
        stepIndices: [0, 1, 2],
        modelId: "m1",
        modelLabel: "Model 1",
        freshInputTokens: 20_037,
        cacheReadTokens: 0,
        totalInputTokens: 20_037,
        totalOutputTokens: 500,
        thinkingTokens: 200,
        replyTokens: 300,
        estimatedContextTokens: 19_500,
        contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
        latencyMs: 1000,
        ttftMs: 200,
      },
    ];

    const analysis = makeBaseAnalysis(turns, toolSteps);
    const result = analyzeContextBreakdown({ analysis, lastGenBlob: gN, steps, genIdx: 0 });

    expect(result.source).toBe("snapshot");
    expect(result.currentContextTokens).toBe(20_037);
    expect(result.fixedOverheadTotal + result.dynamicTotal).toBe(20_037);
    expect(result.calibrationRatio).toBeGreaterThan(1);

    // Fixed overhead: ordenado descrescente, sem Chat Messages
    expect(result.fixedOverhead.map((f) => f.name)).toEqual(["Tools", "System Prompt", "Rules"]);

    // Duplicatas: a.ts (600 raw + args) > b.ts (150 raw + args)
    expect(result.topDuplicateFiles.length).toBe(2);
    expect(normalizeReadPath(result.topDuplicateFiles[0]!.path)).toBe("c:/Repo/src/a.ts");
    expect(result.topDuplicateFiles[0]!.reads).toBe(2);
    expect(result.topDuplicateFiles[0]!.duplicateReads).toBe(1);
    expect(result.topDuplicateFiles[1]!.path).toBe("/repo/b.ts");

    // Ordenação dinâmica: Protocol & Signatures no final, demais em ordem decrescente
    const dynNames = result.dynamicCategories.map((d) => d.category);
    expect(dynNames[dynNames.length - 1]).toBe("Protocol & Signatures");
    const nonTail = result.dynamicCategories.slice(0, -1);
    for (let i = 1; i < nonTail.length; i++) {
      expect(nonTail[i - 1]!.tokens).toBeGreaterThanOrEqual(nonTail[i]!.tokens);
    }

    // Headroom
    expect(result.headroom.contextLimit).toBe(DEFAULT_CONTEXT_LIMIT);
    expect(result.headroom.contextLimit).toBe(1_000_000);
    expect(result.headroom.to200kTokens).toBe(200_000 - 20_037);
    expect(result.headroom.over200k).toBe(false);

    // Formatter inclui seções esperadas
    const md = formatContextBreakdownMd(result, { title: "Test Session" });
    expect(md).toContain("Fixed Overhead");
    expect(md).toContain("Dynamic Window — Largest First");
    expect(md).toContain("Top Duplicate File Reads");
  });

  test("usa steps-fallback após COMPACTION com Residual / Unattributed explícito", () => {
    const tools: ToolStepRecord[] = [
      // Antes da compactação (não deve entrar na janela ativa)
      makeToolStep(1, "read_file", "/old/file.ts", "old1", 33, 3300),
      // Pós-compactação (janela ativa)
      makeToolStep(5, "read_file", "/active/a.ts", "c1", 33, 3300), // ~1010 tokens
      makeToolStep(6, "read_file", "/active/a.ts", "c2", 33, 3300), // ~1010 tokens (duplicado)
      makeToolStep(7, "run_command", "bun test", "c3", 33, 1650), // ~510 tokens
    ];

    const turns: GenTurnTelemetry[] = [
      {
        genIdx: 0,
        stepIndices: [0, 1],
        modelId: "m1",
        modelLabel: "Model 1",
        freshInputTokens: 30_000,
        cacheReadTokens: 0,
        totalInputTokens: 30_000,
        totalOutputTokens: 200,
        thinkingTokens: 0,
        replyTokens: 200,
        estimatedContextTokens: 28_000,
        contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
        latencyMs: 500,
        ttftMs: 100,
      },
      {
        genIdx: 1,
        stepIndices: [2, 3],
        modelId: "m1",
        modelLabel: "Model 1",
        freshInputTokens: 12_000,
        cacheReadTokens: 0,
        totalInputTokens: 12_000, // COMPACTION (drop 18k >= 5k)
        totalOutputTokens: 200,
        thinkingTokens: 0,
        replyTokens: 200,
        estimatedContextTokens: 11_800,
        contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
        latencyMs: 500,
        ttftMs: 100,
      },
      {
        genIdx: 2,
        stepIndices: [5, 6, 7],
        modelId: "m1",
        modelLabel: "Model 1",
        freshInputTokens: 5_000,
        cacheReadTokens: 12_000,
        totalInputTokens: 17_000,
        totalOutputTokens: 200,
        thinkingTokens: 0,
        replyTokens: 200,
        estimatedContextTokens: 16_900,
        contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
        latencyMs: 500,
        ttftMs: 100,
      },
    ];

    const analysis = makeBaseAnalysis(turns, tools);
    const steps: ContextStepRef[] = tools.map((ts) => ({
      stepIdx: ts.stepIdx,
      stepType: 132,
      toolStep: ts,
    }));

    // Blob podado (sem ctxInner.f3 nem inner.f2)
    const prunedBlob = new Uint8Array(fBytes(1, fBytes(4, [...fVarint(2, 5000), ...fVarint(5, 12000)])));
    const result = analyzeContextBreakdown({ analysis, lastGenBlob: prunedBlob, steps, genIdx: 2 });

    expect(result.source).toBe("steps-fallback");
    expect(result.fixedOverhead[0]?.name).toBe("Post-Compaction Baseline");
    expect(result.fixedOverheadTotal).toBe(12_000);
    expect(result.fixedOverheadTotal + result.dynamicTotal).toBe(17_000);

    // Somente /active/a.ts duplicado; /old/file.ts excluído por ser pré-compactação
    expect(result.topDuplicateFiles.length).toBe(1);
    expect(result.topDuplicateFiles[0]!.path).toBe("/active/a.ts");

    // Residual / Unattributed explícito e no final
    const lastDyn = result.dynamicCategories[result.dynamicCategories.length - 1]!;
    expect(lastDyn.category).toBe("Residual / Unattributed");
    expect(lastDyn.tokens).toBeGreaterThan(0);
  });

  test("loadConversationRaw mantém lastGenBlob opt-in e loadLastGenBlob carrega gN", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-ctx-gblob-test-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "conv-xyz.db");
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details TEXT, step_payload BLOB);
    `);
    db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(0, new Uint8Array([1, 2]));
    db.query("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(1, new Uint8Array([9, 8, 7]));
    db.close();

    const withoutFlag = loadConversationRaw(dir, "conv-xyz");
    expect(withoutFlag).not.toBeNull();
    expect(withoutFlag!.lastGenBlob).toBeUndefined();

    const withFlag = loadConversationRaw(dir, "conv-xyz", { includeLastGenBlob: true });
    expect(withFlag).not.toBeNull();
    expect(withFlag!.lastGenBlob).toEqual(new Uint8Array([9, 8, 7]));

    expect(loadLastGenBlob(dir, "conv-xyz")).toEqual(new Uint8Array([9, 8, 7]));
    expect(loadLastGenBlob(dir, "missing")).toBeNull();
  });
});
