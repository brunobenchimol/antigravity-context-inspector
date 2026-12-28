import { describe, expect, test } from "bun:test";
import { analyzeSession } from "../src/core/analyzer.ts";
import {
  extractInvokeSubagentMetaMap,
  extractSubagentMetaFromMetadataBlob,
  extractSubagentMetaFromRawSummary,
  formatSubagentLabel,
  resolveSubagentDisplayLabel,
  truncateSubagentLabel,
} from "../src/core/subagent-labels.ts";
import { buildSubagentTree, type SubagentTreeNodeInput } from "../src/core/subagent-tree.ts";
import { minePatterns } from "../src/core/mine.ts";
import { formatSessionInspectMd } from "../src/cli/formatters.ts";
import { formatMineReportMd } from "../src/cli/mine-formatter.ts";
import { formatSubagentTreeMd } from "../src/cli/subagent-formatter.ts";
import { formatMineSessionTitle } from "../src/sidecar/mine-api.ts";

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

function encodeStringField(fieldNum: number, str: string): Uint8Array {
  const textBytes = new TextEncoder().encode(str);
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(textBytes.length);
  return new Uint8Array([...tag, ...len, ...textBytes]);
}

function encodeBytesField(fieldNum: number, payload: Uint8Array): Uint8Array {
  const tag = encodeVarint((fieldNum << 3) | 2);
  const len = encodeVarint(payload.length);
  return new Uint8Array([...tag, ...len, ...payload]);
}

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function buildMetadataBlob(agentName: string, taskTitle: string): Uint8Array {
  const f8 = concatBytes(
    agentName ? encodeStringField(1, agentName) : new Uint8Array(),
    taskTitle ? encodeStringField(2, taskTitle) : new Uint8Array(),
  );
  return encodeBytesField(8, f8);
}

function buildRawSummaryBlob(agentName: string, taskTitle: string): Uint8Array {
  return encodeBytesField(17, buildMetadataBlob(agentName, taskTitle));
}

function makeNodeInput(
  id: string,
  title: string,
  opts: {
    parentId?: string;
    agentName?: string;
    taskTitle?: string;
    tsMs?: number;
  } = {},
): SubagentTreeNodeInput {
  const tsIso = new Date(opts.tsMs ?? 1_700_000_000_000).toISOString();
  const analysis = analyzeSession(
    { conversationId: id, title, lastModifiedTime: tsIso },
    [
      {
        genIdx: 0,
        stepIndices: [0],
        modelId: "gemini-pro",
        modelLabel: "Gemini Pro",
        freshInputTokens: 1000,
        cacheReadTokens: 0,
        totalInputTokens: 1000,
        totalOutputTokens: 200,
        thinkingTokens: 50,
        replyTokens: 150,
        estimatedContextTokens: 1000,
        contextLimitTokens: 1_000_000,
        latencyMs: 100,
        ttftMs: 50,
      },
    ],
    [],
  );
  return {
    summary: {
      conversationId: id,
      title,
      stepCount: 2,
      lastModifiedTime: tsIso,
      workspaceUris: ["file:///repo/project"],
      parentConversationId: opts.parentId ?? "",
      ...(opts.agentName ? { agentName: opts.agentName } : {}),
      ...(opts.taskTitle ? { taskTitle: opts.taskTitle } : {}),
    },
    analysis,
    toolSteps: [],
    startedAtMs: opts.tsMs ?? 1_700_000_000_000,
    endedAtMs: (opts.tsMs ?? 1_700_000_000_000) + 10_000,
    subagentType: opts.agentName ?? null,
    taskTitle: opts.taskTitle ?? null,
  };
}

describe("subagent-labels", () => {
  test("extracts agentName and taskTitle from raw_summary (f17.f8) and trajectory_metadata_blob (f8)", () => {
    const metaBlob = buildMetadataBlob("worker_agent", "Worker Phase 2 - Slice 01");
    expect(extractSubagentMetaFromMetadataBlob(metaBlob)).toEqual({
      agentName: "worker_agent",
      taskTitle: "Worker Phase 2 - Slice 01",
    });

    const rawSummary = buildRawSummaryBlob("worker_agent", "Worker Consolidator Phase 3");
    expect(extractSubagentMetaFromRawSummary(rawSummary)).toEqual({
      agentName: "worker_agent",
      taskTitle: "Worker Consolidator Phase 3",
    });
  });

  test("extracts fallback 1:1 Role mapping from parent invoke_subagent calls", () => {
    const map = extractInvokeSubagentMetaMap([
      {
        toolName: "invoke_subagent",
        argsJson: JSON.stringify({ TypeName: "worker_agent", Role: "Worker Phase 1" }),
        resultText: 'Created the following subagent:\n{\n  "conversationId": "11111111-aaaa-bbbb-cccc-000000000001"\n}',
      },
      {
        toolName: "invoke_subagent",
        argsJson: JSON.stringify({ TypeName: "worker_agent", Role: "Worker Phase 2 - Slice 01" }),
        resultText: 'Created the following subagent:\n{\n  "conversationId": "22222222-aaaa-bbbb-cccc-000000000002"\n}',
      },
    ]);
    expect(map.get("11111111-aaaa-bbbb-cccc-000000000001")).toEqual({
      agentName: "worker_agent",
      taskTitle: "Worker Phase 1",
    });
    expect(map.get("22222222-aaaa-bbbb-cccc-000000000002")).toEqual({
      agentName: "worker_agent",
      taskTitle: "Worker Phase 2 - Slice 01",
    });
  });

  test("formats distinct taskTitle ahead of [role], falls back cleanly, and never duplicates", () => {
    expect(formatSubagentLabel("Worker Consolidator Phase 3", "worker_agent")).toBe(
      "Worker Consolidator Phase 3 [worker_agent]",
    );
    expect(formatSubagentLabel("", "research")).toBe("[research]");
    expect(formatSubagentLabel("research", "research")).toBe("[research]");
    expect(formatSubagentLabel("[worker_agent]", "worker_agent")).toBe("[worker_agent]");
    expect(formatSubagentLabel("abcd1234", "worker_agent", "abcd1234-0000-0000-0000-000000000001")).toBe(
      "[worker_agent]",
    );
    expect(
      resolveSubagentDisplayLabel({
        conversationId: "abcd1234-0000-0000-0000-000000000001",
        title: "(sem título)",
        taskTitle: "Worker Consolidator Phase 3",
        agentName: "worker_agent",
      }),
    ).toBe("Worker Consolidator Phase 3 [worker_agent]");
    expect(
      formatMineSessionTitle(
        "abcd1234-0000-0000-0000-000000000001",
        "abcd1234",
        "worker_agent",
        "Worker Consolidator Phase 3",
      ),
    ).toBe("Worker Consolidator Phase 3 [worker_agent]");
    expect(formatMineSessionTitle("abcd1234-0000-0000-0000-000000000001", "abcd1234")).toBe("");
  });

  test("preserves discriminating suffix when truncating overly long task titles", () => {
    const longTask =
      "Very Detailed Pipeline Subagent Execution Across Multiple Historical Documents - Slice 06";
    const truncated = truncateSubagentLabel(longTask, "worker_agent", 72);
    expect(truncated.length).toBeLessThanOrEqual(72);
    expect(truncated.endsWith("Slice 06 [worker_agent]")).toBe(true);
    expect(truncated).toContain("…");
  });

  test("disambiguates homonymous subagents across tree, mine scoreboard, and direct inspect header", () => {
    const parentId = "parent00-0000-0000-0000-000000000000";
    const parent = makeNodeInput(parentId, "Fan-Out Parent Session", { tsMs: 1_700_000_000_000 });
    const children = [
      makeNodeInput("child001-0000-0000-0000-000000000001", "(sem título)", {
        parentId,
        agentName: "worker_agent",
        taskTitle: "Worker Extractor Phase 1",
        tsMs: 1_700_000_010_000,
      }),
      makeNodeInput("child002-0000-0000-0000-000000000002", "(sem título)", {
        parentId,
        agentName: "worker_agent",
        taskTitle: "Worker Phase 2 - Slice 01",
        tsMs: 1_700_000_020_000,
      }),
      makeNodeInput("child003-0000-0000-0000-000000000003", "(sem título)", {
        parentId,
        agentName: "worker_agent",
        taskTitle: "Worker Consolidator Phase 3",
        tsMs: 1_700_000_030_000,
      }),
      makeNodeInput("child004-0000-0000-0000-000000000004", "(sem título)", {
        parentId,
        agentName: "research",
        tsMs: 1_700_000_040_000,
      }),
    ];

    const tree = buildSubagentTree(parent, children);
    expect(tree.nodes.slice(1).map((n) => n.title)).toEqual([
      "Worker Extractor Phase 1 [worker_agent]",
      "Worker Phase 2 - Slice 01 [worker_agent]",
      "Worker Consolidator Phase 3 [worker_agent]",
      "[research]",
    ]);

    const treeMd = formatSubagentTreeMd(tree);
    expect(treeMd).toContain("Worker Extractor Phase 1 [worker_agent]");
    expect(treeMd).toContain("Worker Phase 2 - Slice 01 [worker_agent]");
    expect(treeMd).toContain("Worker Consolidator Phase 3 [worker_agent]");
    expect(treeMd).toContain("[research]");

    const mineReport = minePatterns([parent, ...children], {
      sessionIds: [parentId],
      withSubagents: true,
      includeSubagents: true,
      minTurns: 1,
    });
    const mineMd = formatMineReportMd(mineReport);
    expect(mineMd).toContain("↳ `child001` Worker Extractor Phase 1 [worker_agent]");
    expect(mineMd).toContain("↳ `child002` Worker Phase 2 - Slice 01 [worker_agent]");
    expect(mineMd).toContain("↳ `child003` Worker Consolidator Phase 3 [worker_agent]");
    expect(mineMd).toContain("↳ `child004` [research]");

    const directInspectMd = formatSessionInspectMd(children[2]!.analysis, undefined, {
      taskTitle: children[2]!.taskTitle,
      agentName: children[2]!.summary.agentName,
    });
    expect(directInspectMd.startsWith("# Sessão `child003` — Worker Consolidator Phase 3 [worker_agent]")).toBe(true);
    expect(directInspectMd).not.toContain("(sem título)");
  });
});
