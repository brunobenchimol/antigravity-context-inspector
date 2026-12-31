import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { analyzeSession } from "../src/core/analyzer.ts";
import {
  buildBundleBaseName,
  buildBundleDocument,
  resolveBundleFamily,
  slugifyBundleSegment,
} from "../src/core/bundle.ts";
import {
  buildBundleFiles,
  renderSingleFileMarkdown,
  stringifyBundleDocument,
} from "../src/core/bundle-markdown.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import type { MineSessionInput } from "../src/core/mine.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";
import { createZipArchive } from "../src/core/zip-writer.ts";
import { parseBundleArgs, resolveBundleOutputPath } from "../src/cli/bundle-runner.ts";
import { formatCommandHelp, formatMainHelp } from "../src/cli/help.ts";
import type { SessionSummary } from "../src/storage/driver.ts";

function makeGenTurn(
  genIdx: number,
  fresh: number,
  cache: number,
  modelId = "MODEL_A",
  modelLabel = "Model A",
): GenTurnTelemetry {
  return {
    genIdx,
    modelId,
    modelLabel,
    freshInputTokens: fresh,
    cacheReadTokens: cache,
    totalInputTokens: fresh + cache,
    totalOutputTokens: 200,
    thinkingTokens: 80,
    replyTokens: 120,
    latencyMs: 500,
    ttftMs: 120,
    stepIndices: [genIdx * 2],
    estimatedContextTokens: fresh + cache,
    contextLimitTokens: 200_000,
  };
}

function makeSessionInput(params: {
  id: string;
  title: string;
  parentId?: string;
  agentName?: string;
  taskTitle?: string;
  startedAtMs: number;
  turns?: GenTurnTelemetry[];
  toolSteps?: ToolStepRecord[];
  includeCacheBust?: boolean;
}): MineSessionInput {
  const genTurns =
    params.turns ??
    (params.includeCacheBust
      ? [
          makeGenTurn(0, 20_000, 0),
          makeGenTurn(1, 2_000, 20_000),
          makeGenTurn(2, 22_500, 0),
          makeGenTurn(3, 1_500, 22_500),
        ]
      : [makeGenTurn(0, 20_000, 0), makeGenTurn(1, 2_000, 20_000), makeGenTurn(2, 1_500, 22_000)]);

  const toolSteps = params.toolSteps ?? [];
  const plannerTimestamps = new Map(
    genTurns.map((t, idx) => [
      t.stepIndices[0]!,
      {
        stepIdx: t.stepIndices[0]!,
        stepType: 15,
        createdAtMs: params.startedAtMs + idx * 60_000,
        completedAtMs: params.startedAtMs + idx * 60_000 + 5_000,
      },
    ]),
  );
  const analysis = analyzeSession(
    {
      conversationId: params.id,
      title: params.title,
      lastModifiedTime: new Date(params.startedAtMs + genTurns.length * 60_000).toISOString(),
    },
    genTurns,
    toolSteps,
    { plannerTimestamps },
  );

  return {
    summary: {
      conversationId: params.id,
      title: params.title,
      stepCount: toolSteps.length + genTurns.length,
      lastModifiedTime: new Date(params.startedAtMs + genTurns.length * 60_000).toISOString(),
      workspaceUris: ["file:///workspace/sample-app"],
      parentConversationId: params.parentId ?? "",
      ...(params.agentName ? { agentName: params.agentName } : {}),
      ...(params.taskTitle ? { taskTitle: params.taskTitle } : {}),
    },
    analysis,
    toolSteps,
    startedAtMs: params.startedAtMs,
    endedAtMs: params.startedAtMs + genTurns.length * 60_000,
    subagentType: params.agentName ?? null,
    taskTitle: params.taskTitle ?? null,
  };
}

function listZipNamesAndRead(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  const eocdOffset = zip.byteLength - 22;
  const total = view.getUint16(eocdOffset + 10, true);
  let cd = view.getUint32(eocdOffset + 16, true);
  const out = new Map<string, string>();
  for (let i = 0; i < total; i++) {
    const method = view.getUint16(cd + 10, true);
    const nameLen = view.getUint16(cd + 28, true);
    const localOffset = view.getUint32(cd + 42, true);
    const name = decoder.decode(zip.subarray(cd + 46, cd + 46 + nameLen));
    const localCompSize = view.getUint32(localOffset + 18, true);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const raw =
      method === 0
        ? zip.subarray(start, start + localCompSize)
        : new Uint8Array(inflateRawSync(zip.subarray(start, start + localCompSize)));
    out.set(name, decoder.decode(raw));
    cd += 46 + nameLen;
  }
  return out;
}

describe("bundle family resolution and slugs", () => {
  it("climbs from child or grandchild to root parent by default and respects --no-climb", () => {
    const summaries: SessionSummary[] = [
      { conversationId: "root0000-1111", title: "Root", stepCount: 10, lastModifiedTime: "", workspaceUris: [], parentConversationId: "" },
      { conversationId: "child001-2222", title: "Child 1", stepCount: 5, lastModifiedTime: "", workspaceUris: [], parentConversationId: "root0000-1111" },
      { conversationId: "grand001-3333", title: "Grandchild 1", stepCount: 3, lastModifiedTime: "", workspaceUris: [], parentConversationId: "child001-2222" },
    ];
    const childrenMap = new Map<string, string[]>([
      ["root0000-1111", ["child001-2222"]],
      ["child001-2222", ["grand001-3333"]],
    ]);

    const climbed = resolveBundleFamily(summaries, childrenMap, summaries[2]!);
    expect(climbed.climbedToParent).toBe(true);
    expect(climbed.requestedSessionId).toBe("grand001-3333");
    expect(climbed.rootSessionId).toBe("root0000-1111");
    expect(climbed.descendantSummaries.map((s) => s.conversationId)).toEqual(["child001-2222", "grand001-3333"]);
    expect(climbed.depthById.get("grand001-3333")).toBe(2);

    const locked = resolveBundleFamily(summaries, childrenMap, summaries[1]!, { noClimb: true });
    expect(locked.climbedToParent).toBe(false);
    expect(locked.rootSessionId).toBe("child001-2222");
    expect(locked.descendantSummaries.map((s) => s.conversationId)).toEqual(["grand001-3333"]);
  });

  it("protects against cycles in parent relationships", () => {
    const summaries: SessionSummary[] = [
      { conversationId: "cyc00001-aaaa", title: "A", stepCount: 1, lastModifiedTime: "", workspaceUris: [], parentConversationId: "cyc00002-bbbb" },
      { conversationId: "cyc00002-bbbb", title: "B", stepCount: 1, lastModifiedTime: "", workspaceUris: [], parentConversationId: "cyc00001-aaaa" },
    ];
    const family = resolveBundleFamily(summaries, new Map(), summaries[0]!);
    expect(family.rootSessionId).toBeDefined();
    expect(family.descendantSummaries.length).toBe(1);
  });

  it("preserves discriminating suffixes when slugifying long homonymous task titles", () => {
    const longPrefix = "Auditoria forense detalhada de arquitetura modular e cache";
    const s1 = slugifyBundleSegment(`${longPrefix} - Slice 01`);
    const s2 = slugifyBundleSegment(`${longPrefix} - Slice 02`);
    const s3 = slugifyBundleSegment(`${longPrefix} - Phase 3`);
    expect(s1.length).toBeLessThanOrEqual(40);
    expect(s2.length).toBeLessThanOrEqual(40);
    expect(s3.length).toBeLessThanOrEqual(40);
    expect(s1.endsWith("slice-01")).toBe(true);
    expect(s2.endsWith("slice-02")).toBe(true);
    expect(s3.endsWith("phase-3")).toBe(true);
    expect(s1).not.toBe(s2);
  });
});

describe("bundle document, artifacts, and compact mode", () => {
  const baseTs = Date.UTC(2026, 4, 1, 10, 0, 0);

  function buildSampleDoc(compact: boolean) {
    const parent = makeSessionInput({
      id: "parent01-0000-0000",
      title: "Parent Investigation",
      startedAtMs: baseTs,
      includeCacheBust: true,
    });
    const childLate = makeSessionInput({
      id: "child002-0000-0000",
      title: "Child Late",
      parentId: "parent01-0000-0000",
      agentName: "research",
      taskTitle: "Analise de desempenho de pipeline muito extensa - Slice 02",
      startedAtMs: baseTs + 120_000,
    });
    const childEarly = makeSessionInput({
      id: "child001-0000-0000",
      title: "Child Early",
      parentId: "parent01-0000-0000",
      agentName: "research",
      taskTitle: "Analise de desempenho de pipeline muito extensa - Slice 01",
      startedAtMs: baseTs + 60_000,
    });

    return buildBundleDocument({
      requestedSessionId: childEarly.summary.conversationId,
      rootSessionId: parent.summary.conversationId,
      climbedToParent: true,
      inspectorVersion: "1.5.0-dev",
      generatedAt: "2026-05-01T10:30:00.000Z",
      compact,
      parentInput: parent,
      descendantInputs: [childLate, childEarly],
    });
  }

  it("produces complete ordered markdown files + bundle.json without manifest.json", () => {
    const doc = buildSampleDoc(false);
    expect(buildBundleBaseName(doc.meta.rootSessionId)).toBe("agy-ctx-bundle-parent01");
    expect(doc.sessions.map((s) => s.summary.conversationId)).toEqual([
      "parent01-0000-0000",
      "child001-0000-0000",
      "child002-0000-0000",
    ]);

    const files = buildBundleFiles(doc);
    const names = files.map((f) => f.name);
    expect(names[0]).toBe("00-overview.md");
    expect(names[1]).toBe("01-parent-parent01.md");
    expect(names[2]).toMatch(/^02-sub-child001-.*slice-01\.md$/);
    expect(names[3]).toMatch(/^03-sub-child002-.*slice-02\.md$/);
    expect(names[4]).toBe("bundle.json");
    expect(names).not.toContain("manifest.json");

    const zipBytes = createZipArchive(files.map((f) => ({ name: f.name, content: f.content })));
    const zipEntries = listZipNamesAndRead(zipBytes);
    expect([...zipEntries.keys()]).toEqual(names);

    const parsedJson = JSON.parse(zipEntries.get("bundle.json")!) as typeof doc;
    expect(parsedJson.meta.schemaVersion).toBe(1);
    expect(parsedJson.meta.climbedToParent).toBe(true);
    expect(parsedJson.meta.files.length).toBe(names.length);
  });

  it("compact mode minifies JSON and omits trivial NORMAL turns while preserving anomalies", () => {
    const fullDoc = buildSampleDoc(false);
    const compactDoc = buildSampleDoc(true);

    const fullJson = stringifyBundleDocument(fullDoc);
    const compactJson = stringifyBundleDocument(compactDoc);
    expect(fullJson.includes("\n")).toBe(true);
    expect(compactJson.includes("\n")).toBe(false);
    expect(compactJson.length).toBeLessThan(fullJson.length);

    const fullMd = renderSingleFileMarkdown(fullDoc);
    const compactMd = renderSingleFileMarkdown(compactDoc);
    expect(fullMd).toContain("CACHE_BUST");
    expect(compactMd).toContain("CACHE_BUST");
    expect(compactMd).toContain("NORMAL omitidos");
    expect(compactMd).toContain("Family Hygiene & Anomalies Matrix");
    expect(compactMd).toContain("Expanded Inline Scripts");
  });
});

describe("bundle CLI args, path resolution, and contextual help", () => {
  it("enforces mutually exclusive output modes and respects explicit extensions", () => {
    expect(() => parseBundleArgs(["bundle", "abc", "--zip", "--dir"])).toThrow(/mutuamente exclusivos/i);
    expect(() => parseBundleArgs(["bundle", "abc", "--single-file", "--zip"])).toThrow(/mutuamente exclusivos/i);

    const dir = mkdtempSync(join(tmpdir(), "agy-bundle-path-"));
    try {
      expect(resolveBundleOutputPath("zip", "md", dir, "abcd1234-full")).toBe(
        join(dir, "agy-ctx-bundle-abcd1234.zip"),
      );
      expect(resolveBundleOutputPath("zip", "md", join(dir, "custom.zip"), "abcd1234-full")).toBe(
        join(dir, "custom.zip"),
      );
      expect(resolveBundleOutputPath("single-file", "json", dir, "abcd1234-full")).toBe(
        join(dir, "agy-ctx-bundle-abcd1234.json"),
      );
      expect(resolveBundleOutputPath("single-file", "md", join(dir, "report.md"), "abcd1234-full")).toBe(
        join(dir, "report.md"),
      );
      expect(resolveBundleOutputPath("dir", "md", dir, "abcd1234-full")).toBe(
        join(dir, "agy-ctx-bundle-abcd1234"),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders main help and contextual command help via CLI", () => {
    expect(formatMainHelp()).toContain("bundle <conversation_id|prefixo>");
    expect(formatCommandHelp("inspect")).toContain("--expand-inline-scripts");
    expect(formatCommandHelp("bundle")).toContain("--no-climb");
    expect(formatCommandHelp("mine")).toContain("--with-subagents");

    const cliRun = (args: string[]) =>
      Bun.spawnSync([process.execPath, "run", "src/cli/index.ts", ...args], {
        cwd: process.cwd(),
        stdout: "pipe",
        stderr: "pipe",
      });

    const helpAll = new TextDecoder().decode(cliRun(["help"]).stdout);
    const helpInspect = new TextDecoder().decode(cliRun(["help", "inspect"]).stdout);
    const helpBundle = new TextDecoder().decode(cliRun(["help", "bundle"]).stdout);
    const bundleFlagHelp = new TextDecoder().decode(cliRun(["bundle", "--help"]).stdout);

    expect(helpAll).toContain("bundle");
    expect(helpInspect).toContain("Uso: agy-ctx inspect");
    expect(helpBundle).toContain("Uso: agy-ctx bundle");
    expect(bundleFlagHelp).toContain("Uso: agy-ctx bundle");
  });

  it("derives generatedAt and mine nowMs deterministically from explicit generatedAt", () => {
    const parent = makeSessionInput({
      id: "root0000-1111-2222-3333-444444444444",
      title: "Deterministic Bundle",
      startedAtMs: Date.parse("2026-12-01T10:00:00.000Z"),
    });
    const fixedTs = "2026-12-15T12:34:56.000Z";
    const docA = buildBundleDocument({
      requestedSessionId: parent.summary.conversationId,
      rootSessionId: parent.summary.conversationId,
      climbedToParent: false,
      inspectorVersion: "1.5.1-dev",
      generatedAt: fixedTs,
      parentInput: parent,
      descendantInputs: [],
    });
    const docB = buildBundleDocument({
      requestedSessionId: parent.summary.conversationId,
      rootSessionId: parent.summary.conversationId,
      climbedToParent: false,
      inspectorVersion: "1.5.1-dev",
      generatedAt: fixedTs,
      parentInput: parent,
      descendantInputs: [],
    });
    expect(docA.meta.generatedAt).toBe(fixedTs);
    expect(docB.meta.generatedAt).toBe(fixedTs);
    expect(docA.mine.header).toEqual(docB.mine.header);

    const docDefault = buildBundleDocument({
      requestedSessionId: parent.summary.conversationId,
      rootSessionId: parent.summary.conversationId,
      climbedToParent: false,
      inspectorVersion: "1.5.1-dev",
      parentInput: parent,
      descendantInputs: [],
    });
    expect(Number.isFinite(Date.parse(docDefault.meta.generatedAt))).toBe(true);
  });
});
