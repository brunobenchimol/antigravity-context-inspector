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
import { formatSessionInspectMd, formatTurnTime } from "../src/cli/formatters.ts";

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

  test("propaga timestampMs nos turnos do Sidecar e faz fallback para null quando ausente", () => {
    const t0 = new Date(2026, 11, 8, 19, 21, 5).getTime();
    const t1End = new Date(2026, 11, 8, 19, 22, 10).getTime();

    const session = analyzeSession(
      { conversationId: "ts-prop", title: "Timestamp Propagation", lastModifiedTime: "" },
      [
        {
          genIdx: 0,
          stepIndices: [1],
          modelId: "gemini-4-hydrogen",
          modelLabel: "Gemini 4 Hydrogen",
          freshInputTokens: 20_000,
          cacheReadTokens: 0,
          totalInputTokens: 20_000,
          totalOutputTokens: 100,
          thinkingTokens: 50,
          replyTokens: 50,
          estimatedContextTokens: 20_000,
          contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
          latencyMs: 500,
          ttftMs: 100,
        },
        {
          genIdx: 1,
          stepIndices: [2],
          modelId: "gemini-4-hydrogen",
          modelLabel: "Gemini 4 Hydrogen",
          freshInputTokens: 5_000,
          cacheReadTokens: 20_000,
          totalInputTokens: 25_000,
          totalOutputTokens: 100,
          thinkingTokens: 50,
          replyTokens: 50,
          estimatedContextTokens: 25_000,
          contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
          latencyMs: 400,
          ttftMs: 90,
        },
        {
          genIdx: 2,
          stepIndices: [3],
          modelId: "gemini-4-hydrogen",
          modelLabel: "Gemini 4 Hydrogen",
          freshInputTokens: 2_000,
          cacheReadTokens: 25_000,
          totalInputTokens: 27_000,
          totalOutputTokens: 100,
          thinkingTokens: 50,
          replyTokens: 50,
          estimatedContextTokens: 27_000,
          contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
          latencyMs: 300,
          ttftMs: 80,
        },
      ],
      [
        {
          stepIdx: 1,
          stepType: 132,
          status: 3,
          hasError: false,
          callId: "c1",
          toolName: "read_file",
          target: "AGENTS.md",
          argsBytes: 50,
          resultBytes: 500,
          payloadBytes: 600,
          spilledToDisk: false,
          createdAtMs: t0,
          completedAtMs: t0 + 1000,
          genIdxRef: 0,
        },
        {
          stepIdx: 2,
          stepType: 132,
          status: 3,
          hasError: false,
          callId: "c2",
          toolName: "edit_file",
          target: "src/app.ts",
          argsBytes: 50,
          resultBytes: 200,
          payloadBytes: 300,
          spilledToDisk: false,
          createdAtMs: null,
          completedAtMs: t1End,
          genIdxRef: 1,
        },
      ],
    );

    expect(session.turns.map((t) => t.timestampMs)).toEqual([t0, t1End, null]);
  });

  test("formata coluna Time em formatSessionInspectMd com DD/MM HH:MM:SS e fallback —", () => {
    const t0 = new Date(2026, 11, 8, 19, 21, 5).getTime();
    const t1 = new Date(2026, 11, 8, 19, 30, 0).getTime();

    expect(formatTurnTime(t0)).toBe("08/12 19:21:05");
    expect(formatTurnTime(null)).toBe("—");
    expect(formatTurnTime(undefined)).toBe("—");
    expect(formatTurnTime(0)).toBe("—");
    expect(formatTurnTime(Number.NaN)).toBe("—");

    const session = analyzeSession(
      { conversationId: "inspect-time-1", title: "Inspect Time", lastModifiedTime: "2026-12-08" },
      [
        {
          genIdx: 0,
          stepIndices: [1],
          modelId: "gemini-4-hydrogen",
          modelLabel: "Gemini 4 Hydrogen",
          freshInputTokens: 30_000,
          cacheReadTokens: 0,
          totalInputTokens: 30_000,
          totalOutputTokens: 100,
          thinkingTokens: 50,
          replyTokens: 50,
          estimatedContextTokens: 30_000,
          contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
          latencyMs: 500,
          ttftMs: 100,
        },
        {
          genIdx: 1,
          stepIndices: [],
          modelId: "gemini-4-hydrogen",
          modelLabel: "Gemini 4 Hydrogen",
          freshInputTokens: 32_000,
          cacheReadTokens: 0,
          totalInputTokens: 32_000,
          totalOutputTokens: 100,
          thinkingTokens: 50,
          replyTokens: 50,
          estimatedContextTokens: 32_000,
          contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
          latencyMs: 500,
          ttftMs: 100,
        },
      ],
      [
        {
          stepIdx: 1,
          stepType: 132,
          status: 3,
          hasError: false,
          callId: "c1",
          toolName: "read_file",
          target: "AGENTS.md",
          argsBytes: 50,
          resultBytes: 500,
          payloadBytes: 600,
          spilledToDisk: false,
          createdAtMs: t0,
          completedAtMs: t1,
          genIdxRef: 0,
        },
      ],
    );

    const md = formatSessionInspectMd(session);
    expect(md).toContain("| Turno | Time | Evento | Fresh In | Cache Read | Total In | Δ In | Out (Thk/Rep) | Gap | Modelo |");
    expect(md).toContain("| 0 | 08/12 19:21:05 | NORMAL | 30,000 | 0 | 30,000 | +30,000 | 100 (50/50) | - | Gemini 4 Hydrogen |");
    expect(md).toContain("| 1 | — | CACHE_BUST | 32,000 | 0 | 32,000 | +2,000 | 100 (50/50) | - | Gemini 4 Hydrogen |");
  });
});
