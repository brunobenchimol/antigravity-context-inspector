import { describe, expect, test } from "bun:test";
import {
  CACHE_TTL_MS,
  DEFAULT_CONTEXT_LIMIT,
  classifyContextZone,
  collectTtlCurveFilterOptions,
  computeTtlRemainingMs,
  filterTtlCurveSessions,
  normalizePathLike,
  resolveWorkspaceRoot,
  selectTargetSession,
  toWorkspaceRelative,
  type SessionCandidate,
  type TtlCurveSessionInput,
} from "../src/sidecar/state.ts";
import { analyzeSession } from "../src/core/analyzer.ts";

describe("sidecar state helpers", () => {
  test("normaliza URIs file://, barras Windows e caixa", () => {
    expect(normalizePathLike("file:///C%3A/Users/dev/Workspaces/My%20App/")).toBe(
      "c:/users/dev/workspaces/my app",
    );
    expect(normalizePathLike("c:\\Users\\dev\\Workspaces\\My App")).toBe(
      "c:/users/dev/workspaces/my app",
    );
  });

  test("classifica zonas de contexto (160k / 200k / 300k)", () => {
    expect(classifyContextZone(85_000)).toBe("SAUDAVEL");
    expect(classifyContextZone(160_000)).toBe("APROXIMANDO_200K");
    expect(classifyContextZone(200_000)).toBe("LONG_CONTEXT");
    expect(classifyContextZone(300_000)).toBe("EVICTION_RISK");
  });

  test("calcula contagem regressiva do TTL de 5 minutos", () => {
    const now = 1_000_000;
    expect(computeTtlRemainingMs(now - 60_000, now)).toBe(CACHE_TTL_MS - 60_000);
    expect(computeTtlRemainingMs(now - 350_000, now)).toBe(0);
  });

  test("prioriza conversa fixada, depois workspace aberto e por fim mais recente", () => {
    const candidates: SessionCandidate[] = [
      {
        conversationId: "aaaa1111",
        title: "Backend API",
        mtimeMs: 2000,
        workspaces: ["c:/Users/dev/Workspaces/backend-api"],
      },
      {
        conversationId: "bbbb2222",
        title: "Frontend Web",
        mtimeMs: 1000,
        workspaces: ["c:/Users/dev/Workspaces/frontend-web"],
      },
    ];

    const byWs = selectTargetSession(candidates, {
      workspaceUris: ["file:///C%3A/Users/dev/Workspaces/frontend-web"],
    });
    expect(byWs.chosen?.conversationId).toBe("bbbb2222");
    expect(byWs.workspaceMatched).toBe(true);

    const pinned = selectTargetSession(candidates, {
      conversationId: "aaaa",
      workspaceUris: ["file:///C%3A/Users/dev/Workspaces/frontend-web"],
    });
    expect(pinned.chosen?.conversationId).toBe("aaaa1111");

    const fallback = selectTargetSession(candidates, { workspaceUris: ["d:/other"] });
    expect(fallback.chosen?.conversationId).toBe("aaaa1111");
    expect(fallback.workspaceMatched).toBe(false);
  });

  test("ignora artefatos em .gemini/ e outliers para não colapsar workspaceRoot para %HOME%", () => {
    const root = resolveWorkspaceRoot(
      [],
      [],
      [
        "c:\\Users\\dev\\.gemini\\antigravity\\brain\\1234\\task.md",
        "c:\\Users\\dev\\Workspaces\\MyApp\\AGENTS.md",
        "c:/Users/dev/Workspaces/MyApp/cases/sample/state.json",
        "c:/Users/dev/Workspaces/MyApp/cases/sample/report.md",
        "c:/Users/dev/Desktop/scratch.txt",
      ],
    );
    expect(root).toBe("c:/Users/dev/Workspaces/MyApp");

    expect(toWorkspaceRelative("c:\\Users\\dev\\Workspaces\\MyApp\\AGENTS.md", root)).toBe(
      "AGENTS.md",
    );
    expect(
      toWorkspaceRelative("c:/Users/dev/Workspaces/MyApp/cases/sample/state.json", root),
    ).toBe("cases/sample/state.json");
    expect(toWorkspaceRelative("Get-ChildItem -File", root)).toBe("Get-ChildItem -File");
  });

  test("coleta filtros de modelos/workspaces e filtra sessões para TTL Curve", () => {
    const makeAnalysis = (id: string, modelLabel: string) =>
      analyzeSession(
        { conversationId: id, title: id, lastModifiedTime: "" },
        [
          {
            genIdx: 0,
            stepIndices: [],
            modelId: modelLabel,
            modelLabel,
            freshInputTokens: 1000,
            cacheReadTokens: 0,
            totalInputTokens: 1000,
            totalOutputTokens: 100,
            thinkingTokens: 0,
            replyTokens: 100,
            estimatedContextTokens: 1000,
            contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
            latencyMs: 100,
            ttftMs: 50,
          },
        ],
        [],
      );

    const entries: TtlCurveSessionInput[] = [
      {
        analysis: makeAnalysis("s1", "Gemini 4 Hydrogen"),
        workspaceRoot: "C:\\repo\\alpha",
        hintWorkspaces: [],
      },
      {
        analysis: makeAnalysis("s2", "Gemini 3.8 Neon"),
        workspaceRoot: "/repo/beta",
        hintWorkspaces: ["file:///repo/beta"],
      },
    ];

    const opts = collectTtlCurveFilterOptions(entries);
    expect(opts.models).toEqual(["Gemini 3.8 Neon", "Gemini 4 Hydrogen"]);
    expect(opts.workspaces).toEqual(["/repo/beta", "C:/repo/alpha"]);

    const all = filterTtlCurveSessions(entries, "ALL");
    expect(all.workspaceLabel).toBe("ALL");
    expect(all.analyses.length).toBe(2);

    const alpha = filterTtlCurveSessions(entries, "c:/repo/alpha");
    expect(alpha.analyses.map((a) => a.conversationId)).toEqual(["s1"]);
  });

  test("deduplica workspaces ignorando caixa e filtra case-insensitively", () => {
    const makeAnalysis = (id: string) =>
      analyzeSession(
        { conversationId: id, title: id, lastModifiedTime: "" },
        [
          {
            genIdx: 0,
            stepIndices: [],
            modelId: "Gemini 4 Hydrogen",
            modelLabel: "Gemini 4 Hydrogen",
            freshInputTokens: 1000,
            cacheReadTokens: 0,
            totalInputTokens: 1000,
            totalOutputTokens: 100,
            thinkingTokens: 0,
            replyTokens: 100,
            estimatedContextTokens: 1000,
            contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
            latencyMs: 100,
            ttftMs: 50,
          },
        ],
        [],
      );

    const entries: TtlCurveSessionInput[] = [
      {
        analysis: makeAnalysis("win-lower"),
        workspaceRoot: "c:/Users/Dev/MyApp/",
        hintWorkspaces: [],
      },
      {
        analysis: makeAnalysis("win-upper"),
        workspaceRoot: "C:\\users\\dev\\MyApp",
        hintWorkspaces: [],
      },
      {
        analysis: makeAnalysis("win-uri"),
        workspaceRoot: "file:///C%3A/Users/Dev/MyApp",
        hintWorkspaces: ["c:/users/dev/myapp"],
      },
      {
        analysis: makeAnalysis("other"),
        workspaceRoot: "/home/dev/other-repo",
        hintWorkspaces: [],
      },
    ];

    const opts = collectTtlCurveFilterOptions(entries);
    expect(opts.workspaces.length).toBe(2);
    expect(opts.workspaces).toEqual(["/home/dev/other-repo", "c:/Users/Dev/MyApp"]);

    const matched = filterTtlCurveSessions(entries, "C:\\USERS\\DEV\\myapp");
    expect(matched.analyses.map((a) => a.conversationId)).toEqual([
      "win-lower",
      "win-upper",
      "win-uri",
    ]);
  });
});
