import { describe, expect, test } from "bun:test";
import { aggregateSessions, analyzeSession } from "../src/core/analyzer.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { buildSubagentTree } from "../src/core/subagent-tree.ts";
import { formatSessionInspectMd } from "../src/cli/formatters.ts";
import { formatSubagentTreeMd } from "../src/cli/subagent-formatter.ts";
import type { SessionSummary } from "../src/storage/driver.ts";

function makeSummary(conversationId: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    conversationId,
    title: overrides.title ?? `Session ${conversationId.slice(0, 8)}`,
    stepCount: overrides.stepCount ?? 4,
    lastModifiedTime: overrides.lastModifiedTime ?? "2026-12-25T12:00:00.000Z",
    workspaceUris: overrides.workspaceUris ?? ["/workspace/demo"],
    parentConversationId: overrides.parentConversationId ?? "",
    ...(overrides.agentName ? { agentName: overrides.agentName } : {}),
  };
}

function makeTurn(overrides: Partial<GenTurnTelemetry> & { genIdx: number }): GenTurnTelemetry {
  const fresh = overrides.freshInputTokens ?? 10_000;
  const cache = overrides.cacheReadTokens ?? 0;
  const thinking = overrides.thinkingTokens ?? 0;
  const reply = overrides.replyTokens ?? 0;
  const totalOutput = overrides.totalOutputTokens ?? thinking + reply;
  return {
    stepIndices: [overrides.genIdx + 1],
    modelId: "gemini-helium-tiered-xhigh",
    modelLabel: "Gemini Helium (XHigh)",
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: totalOutput,
    thinkingTokens: thinking,
    replyTokens: reply,
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
    latencyMs: 1_200,
    ttftMs: 250,
    ...overrides,
  };
}

describe("thinking vs reply telemetry (SPEC 0012 Bloco A)", () => {
  test("computes exact totalReply in SessionAnalysis and AggregateReport", () => {
    const s1 = analyzeSession(
      { conversationId: "aaaa1111-0000", title: "Heavy Thinking", lastModifiedTime: "2026-12-25T10:00:00Z" },
      [
        makeTurn({ genIdx: 0, freshInputTokens: 20_000, cacheReadTokens: 0, thinkingTokens: 12_000, replyTokens: 6_000, totalOutputTokens: 18_000 }),
        makeTurn({ genIdx: 1, freshInputTokens: 2_000, cacheReadTokens: 20_000, thinkingTokens: 6_592, replyTokens: 8_280, totalOutputTokens: 14_872 }),
      ],
      [],
    );

    expect(s1.totalOutput).toBe(32_872);
    expect(s1.totalThinking).toBe(18_592);
    expect(s1.totalReply).toBe(14_280);

    // Even when totalOutput differs from thinking + reply (e.g., provider rounding), totalReply sums replyTokens exactly.
    const s2 = analyzeSession(
      { conversationId: "bbbb2222-0000", title: "Mixed Output", lastModifiedTime: "2026-12-25T11:00:00Z" },
      [
        makeTurn({ genIdx: 0, freshInputTokens: 10_000, cacheReadTokens: 0, thinkingTokens: 251, replyTokens: 60, totalOutputTokens: 311 }),
        makeTurn({ genIdx: 1, freshInputTokens: 500, cacheReadTokens: 10_000, thinkingTokens: 100, replyTokens: 40, totalOutputTokens: 150 }),
      ],
      [],
    );

    expect(s2.totalOutput).toBe(461);
    expect(s2.totalThinking).toBe(351);
    expect(s2.totalReply).toBe(100);

    const agg = aggregateSessions("ALL", [s1, s2]);
    expect(agg.totalOutput).toBe(33_333);
    expect(agg.totalThinking).toBe(18_943);
    expect(agg.totalReply).toBe(14_380);
  });

  test("handles 0-turn sessions cleanly without NaN or division by zero", () => {
    const empty = analyzeSession(
      { conversationId: "00000000-empty", title: "Zero Turns", lastModifiedTime: "2026-12-25T12:00:00Z" },
      [],
      [],
    );

    expect(empty.turnCount).toBe(0);
    expect(empty.totalOutput).toBe(0);
    expect(empty.totalThinking).toBe(0);
    expect(empty.totalReply).toBe(0);

    const md = formatSessionInspectMd(empty);
    expect(md).toContain("| Output (Thinking / Reply) | 0 (0 / 0) |");
    expect(md).toContain("| Out (Thk/Rep) |");

    const agg = aggregateSessions("ALL", [empty]);
    expect(agg.totalOutput).toBe(0);
    expect(agg.totalThinking).toBe(0);
    expect(agg.totalReply).toBe(0);
  });

  test("formats inspect header percentage and per-turn Out (Thk/Rep) column", () => {
    const analysis = analyzeSession(
      { conversationId: "3658695c-aaaa", title: "Helium Run", lastModifiedTime: "2026-12-25T12:00:00Z" },
      [
        makeTurn({ genIdx: 0, freshInputTokens: 22_000, cacheReadTokens: 0, thinkingTokens: 1_200, replyTokens: 600, totalOutputTokens: 1_800 }),
        makeTurn({
          genIdx: 1,
          modelId: "gemini-3.8-flash",
          modelLabel: "Gemini 3.8 Flash",
          freshInputTokens: 23_000,
          cacheReadTokens: 0,
          thinkingTokens: 17_392,
          replyTokens: 13_680,
          totalOutputTokens: 31_072,
        }),
        makeTurn({
          genIdx: 2,
          modelId: "gemini-helium-tiered-xhigh",
          modelLabel: "Gemini Helium (XHigh)",
          freshInputTokens: 24_000,
          cacheReadTokens: 0,
          thinkingTokens: 0,
          replyTokens: 0,
          totalOutputTokens: 0,
        }),
      ],
      [],
    );

    const md = formatSessionInspectMd(analysis);
    expect(md).toContain("| Output (Thinking / Reply) | 32,872 (18,592 / 14,280 · 56.6% think) |");
    expect(md).toContain("| Turno | Time | Evento | Fresh In | Cache Read | Total In | Δ In | Out (Thk/Rep) | Gap | Modelo |");
    expect(md).toContain("| 1.8k (1.2k/600) |");
    expect(md).toContain("| 31.1k (17.4k/13.7k) |");
    expect(md).toContain("| — |");
  });

  test("populates SubagentTreeNode and SubagentTreeRollup thinking/reply metrics and CLI markdown", () => {
    const parentSummary = makeSummary("783ee028-parent", { title: "Orchestrator Root" });
    const parentAnalysis = analyzeSession(
      { conversationId: parentSummary.conversationId, title: parentSummary.title, lastModifiedTime: parentSummary.lastModifiedTime },
      [
        makeTurn({ genIdx: 0, freshInputTokens: 30_000, cacheReadTokens: 0, thinkingTokens: 18_592, replyTokens: 14_280, totalOutputTokens: 32_872 }),
      ],
      [],
    );

    const child1Summary = makeSummary("child111-0000", {
      title: "Research Sub",
      parentConversationId: parentSummary.conversationId,
      agentName: "research",
    });
    const child1Analysis = analyzeSession(
      { conversationId: child1Summary.conversationId, title: child1Summary.title, lastModifiedTime: child1Summary.lastModifiedTime },
      [
        makeTurn({ genIdx: 0, freshInputTokens: 12_000, cacheReadTokens: 0, thinkingTokens: 251, replyTokens: 60, totalOutputTokens: 311 }),
      ],
      [],
    );

    const child0Summary = makeSummary("child000-0000", {
      title: "(sem título)",
      parentConversationId: parentSummary.conversationId,
      agentName: "research",
    });
    const child0Analysis = analyzeSession(
      { conversationId: child0Summary.conversationId, title: child0Summary.title, lastModifiedTime: child0Summary.lastModifiedTime },
      [],
      [],
    );

    const report = buildSubagentTree(
      { summary: parentSummary, analysis: parentAnalysis, toolSteps: [], startedAtMs: 1_000, endedAtMs: 5_000 },
      [
        { summary: child1Summary, analysis: child1Analysis, toolSteps: [], startedAtMs: 2_000, endedAtMs: 3_000 },
        { summary: child0Summary, analysis: child0Analysis, toolSteps: [], startedAtMs: 3_500, endedAtMs: 3_600 },
      ],
    );

    expect(report.nodes[0]!.totalOutput).toBe(32_872);
    expect(report.nodes[0]!.totalThinking).toBe(18_592);
    expect(report.nodes[0]!.totalReply).toBe(14_280);

    expect(report.nodes[1]!.totalOutput).toBe(311);
    expect(report.nodes[1]!.totalThinking).toBe(251);
    expect(report.nodes[1]!.totalReply).toBe(60);

    expect(report.nodes[2]!.totalOutput).toBe(0);
    expect(report.nodes[2]!.totalThinking).toBe(0);
    expect(report.nodes[2]!.totalReply).toBe(0);

    expect(report.rollup.childrenOutput).toBe(311);
    expect(report.rollup.childrenThinking).toBe(251);
    expect(report.rollup.childrenReply).toBe(60);
    expect(report.rollup.combinedOutput).toBe(33_183);
    expect(report.rollup.combinedThinking).toBe(18_843);
    expect(report.rollup.combinedReply).toBe(14_340);

    const md = formatSubagentTreeMd(report);
    expect(md).toContain("| Out (Thk/Rep) |");
    expect(md).toContain("| 32.9k (18.6k/14.3k) |");
    expect(md).toContain("| 311 (251/60) |");
    expect(md).toContain("| — |");
    expect(md).toContain("**311** Out (251/60 · 80.7% think)");
    expect(md).toContain("**33,183** Out (18,843/14,340 · 56.8% think)");

    // 0 children case
    const solo = buildSubagentTree(
      { summary: parentSummary, analysis: parentAnalysis, toolSteps: [] },
      [],
    );
    expect(solo.rollup.childrenOutput).toBe(0);
    expect(solo.rollup.childrenThinking).toBe(0);
    expect(solo.rollup.childrenReply).toBe(0);
    expect(solo.rollup.combinedOutput).toBe(32_872);
    expect(solo.rollup.combinedThinking).toBe(18_592);
    expect(solo.rollup.combinedReply).toBe(14_280);
  });

  test("sanitizes multiline and pipe targets in Top 10 Maiores Injeções Markdown table", () => {
    const analysis = analyzeSession(
      { conversationId: "b7ee8337-test", title: "Multiline Target", lastModifiedTime: "2026-12-25T12:00:00Z" },
      [
        makeTurn({ genIdx: 0, freshInputTokens: 20_000, cacheReadTokens: 0, thinkingTokens: 100, replyTokens: 100 }),
        makeTurn({ genIdx: 1, freshInputTokens: 5_000, cacheReadTokens: 20_000, thinkingTokens: 100, replyTokens: 100 }),
      ],
      [
        {
          stepIdx: 1,
          stepType: 132,
          status: 3,
          hasError: false,
          isError: false,
          callId: "c1",
          toolName: "run_command",
          target: "$probes = @(\r\n  'a' | Select-Object,\n  'b'\n)",
          commandLine: "$probes = @(\r\n  'a' | Select-Object,\n  'b'\n)",
          argsBytes: 50,
          resultBytes: 1_024,
          payloadBytes: 1_100,
          spilledToDisk: false,
          createdAtMs: 1_000,
          completedAtMs: 2_000,
          genIdxRef: 0,
        },
      ],
    );

    const md = formatSessionInspectMd(analysis);
    const injSection = md.split("## Top 10 Maiores Injeções (Área sob a Curva)")[1]!.split("## Eventos Relevantes")[0]!;
    const dataRows = injSection
      .trim()
      .split("\n")
      .filter((line) => line.startsWith("| 1 |"));
    expect(dataRows).toHaveLength(1);
    expect(dataRows[0]).toContain("`$probes = @( ↵ 'a' \\| Select-Object, ↵ 'b' ↵ )`");
    expect(dataRows[0]!.includes("\n")).toBe(false);
  });
});
