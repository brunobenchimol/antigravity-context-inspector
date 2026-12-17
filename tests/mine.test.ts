import { describe, expect, test } from "bun:test";
import { analyzeSession } from "../src/core/analyzer.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { minePatterns, type MineSessionInput } from "../src/core/mine.ts";
import {
  BIT_HAS_CODE_WRITE,
  BIT_HAS_DOC_WRITE,
  BIT_HAS_DOMAIN_PATH,
  BIT_HAS_MCP,
  BIT_HAS_SHELL,
  BIT_HAS_SUBAGENT,
  classifySessionProfile,
  isBrainArtifact,
  isSpilledOutput,
  normalizeCommandLine,
  toWorkspaceRelativePath,
} from "../src/core/mine-normalize.ts";
import { parseToolStep, type ToolStepRecord } from "../src/core/steps.ts";
import { formatMineReportMd } from "../src/cli/mine-formatter.ts";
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

function buildStepPayload(
  toolName: string,
  argsObj: Record<string, unknown>,
  resultText = "ok",
  genIdxRef = 0,
): Uint8Array {
  const call = [...fStr(1, "call_1"), ...fStr(2, toolName), ...fStr(3, JSON.stringify(argsObj))];
  const ref = fVarint(3, genIdxRef);
  const meta = [...fBytes(4, call), ...fBytes(20, ref)];
  const res = fStr(1, resultText);
  const exec = fBytes(2, res);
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

function makeTool(
  stepIdx: number,
  toolName: string,
  opts: Partial<ToolStepRecord> = {},
): ToolStepRecord {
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
    {
      conversationId: summary.conversationId,
      title: summary.title,
      lastModifiedTime: summary.lastModifiedTime,
    },
    turns,
    toolSteps,
  );
  return { summary, analysis, toolSteps };
}

describe("mine-normalize", () => {
  test("normaliza run_command através de wrappers WSL/PowerShell, caminhos e regras canônicas", () => {
    const ws = ["c:/Users/bruno/Meu Drive/Agents/DocGov"];
    expect(
      normalizeCommandLine(
        `wsl bash -lc 'export PATH="$HOME/.bun/bin:$PATH"; bun test tests/mine.test.ts'`,
        ws,
      ),
    ).toBe("bun test (targeted)");

    expect(normalizeCommandLine(`wsl -- /home/bruno/.bun/bin/bun test --bail`, ws)).toBe(
      "bun test (full)",
    );

    expect(
      normalizeCommandLine(
        `powershell -NoProfile -Command "git status --short; git log -1"`,
        ws,
      ),
    ).toBe("git status");

    expect(normalizeCommandLine(`pwsh -c "bun run typecheck"`, ws)).toBe("bun run typecheck");
    expect(normalizeCommandLine(`cmd /c "bun -e console.log(1)"`, ws)).toBe("bun:inline_script");

    // Multi-line blocks, here-strings, heredocs, and inline JS/TS/Python without raw leaks
    expect(
      normalizeCommandLine(
        `wsl bash -lc 'bun -e "\nconst html = \\"<div>hi</div>\\";\nfor (let i = 0; i < 3; i++) {\n  console.log(html.indexOf(\\"div\\"), i);\n}\n"'`,
        ws,
      ),
    ).toBe("bun:inline_script");
    expect(
      normalizeCommandLine(`bun - <<'EOF'\nimport fs from "node:fs";\nawait Bun.sleep(1);\nEOF`, ws),
    ).toBe("bun:inline_script");
    expect(normalizeCommandLine(`node -e "const a = 1;\nconsole.log(a);"`, ws)).toBe("node:inline_script");
    expect(normalizeCommandLine(`python3 -c "import sys\nprint(sys.version)"`, ws)).toBe("py:inline_script");
    expect(
      normalizeCommandLine(
        `powershell -NoProfile -Command "@'\nline 1\nline 2\n'@\nSelect-String -Path a.txt -Pattern b"`,
        ws,
      ),
    ).toBe("ps:inline_script");
    expect(normalizeCommandLine(`html.indexOf("abc");`, ws)).toBe("bun:inline_script");
    expect(normalizeCommandLine(`i);`, ws)).toBe("bun:inline_script");
    expect(normalizeCommandLine(`rg -n "console.log(" src/`, ws)).toBe("rg console.log(");
    expect(normalizeCommandLine(`bun build --out-dir dist src/index.ts`, ws)).toBe("bun build");

    expect(
      normalizeCommandLine(
        `dotnet run --no-restore --project tests/DocGov.EngineTests -- --linter-only`,
        ws,
      ),
    ).toBe("dotnet run --linter-only");
    expect(normalizeCommandLine(`dotnet test tests/Foo.csproj`, ws)).toBe("dotnet test");

    expect(
      normalizeCommandLine(
        `Get-ChildItem -Path "c:\\Users\\bruno\\Meu Drive\\Agents\\DocGov\\cases" -Recurse`,
        ws,
      ),
    ).toBe("ps:inventory");

    expect(normalizeCommandLine(`$x = 123; Select-String -Path foo.txt -Pattern bar`, ws)).toBe(
      "ps:inline_script",
    );

    expect(normalizeCommandLine(`docker compose up -d`, ws)).toBe("docker compose");
    expect(
      normalizeCommandLine(
        `node c:/Users/bruno/Meu Drive/Agents/DocGov/scripts/tool-abc12345-v1.2.3.js`,
        ws,
      ),
    ).toBe("node <PATH>");
  });

  test("classifica artefatos transitórios e relativiza caminhos case-insensitively", () => {
    expect(
      isBrainArtifact(
        "C:\\Users\\bruno\\.gemini\\antigravity\\brain\\87b5da65-206c-4b90-8b56-47c44d6809d1\\plan.md",
      ),
    ).toBe(true);
    expect(
      isSpilledOutput(
        "/home/bruno/.gemini/antigravity/brain/87b5da65/.system_generated/steps/24/output.txt",
      ),
    ).toBe(true);
    expect(isBrainArtifact("src/core/mine.ts")).toBe(false);

    expect(
      toWorkspaceRelativePath("C:\\Users\\bruno\\Repo\\src\\core\\mine.ts", [
        "c:/users/bruno/repo",
      ]),
    ).toBe("src/core/mine.ts");
    expect(
      toWorkspaceRelativePath("/mnt/c/Users/bruno/Repo/cases/a.json", ["C:\\Users\\bruno\\Repo"]),
    ).toBe("cases/a.json");
  });

  test("aplica bitmask 6-bit e precedência estrita de perfil (com e sem --domain-path)", () => {
    const brainEdit = makeTool(1, "edit_file", {
      targetPath: "C:\\Users\\bruno\\.gemini\\antigravity\\brain\\11111111-1111-1111-1111-111111111111\\notes.md",
    });
    const spilledRead = makeTool(2, "read_file", {
      targetPath: ".system_generated/steps/12/output.txt",
    });
    const domainRead = makeTool(3, "read_file", {
      targetPath: "c:\\Repo\\cases\\case_01\\edital.md",
    });
    const codeWrite = makeTool(4, "write_file", { targetPath: "c:\\Repo\\src\\app.ts" });
    const docWrite = makeTool(5, "edit_file", { targetPath: "c:\\Repo\\README.md" });
    const shell = makeTool(6, "run_command", { commandLine: "bun test" });
    const sub = makeTool(7, "invoke_subagent");
    const mcp = makeTool(8, "call_mcp_tool");

    // Only brain artifact + spilled output -> PLAN_OR_AUDIT
    const planOnly = classifySessionProfile([brainEdit, spilledRead], "/cases/");
    expect(planOnly.profile).toBe("PLAN_OR_AUDIT");
    expect(planOnly.bitmask).toBe(0);

    // Without --domain-path and no MCP, codeWrite wins over docWrite -> CODE_ENG
    const codeProfile = classifySessionProfile([domainRead, docWrite, codeWrite, shell, sub]);
    expect(codeProfile.profile).toBe("CODE_ENG");
    expect(codeProfile.bitmask).toBe(
      BIT_HAS_CODE_WRITE | BIT_HAS_DOC_WRITE | BIT_HAS_SHELL | BIT_HAS_SUBAGENT,
    );

    // With --domain-path /cases/ -> MCP_OR_DOMAIN wins over CODE_ENG
    const domainProfile = classifySessionProfile([domainRead, codeWrite], "/cases/");
    expect(domainProfile.profile).toBe("MCP_OR_DOMAIN");
    expect(domainProfile.bitmask & BIT_HAS_DOMAIN_PATH).toBe(BIT_HAS_DOMAIN_PATH);

    // Doc write only -> DOCS_ONLY
    const docsProfile = classifySessionProfile([docWrite, brainEdit]);
    expect(docsProfile.profile).toBe("DOCS_ONLY");
    expect(docsProfile.bitmask).toBe(BIT_HAS_DOC_WRITE);

    // MCP call -> MCP_OR_DOMAIN
    const mcpProfile = classifySessionProfile([mcp, codeWrite]);
    expect(mcpProfile.profile).toBe("MCP_OR_DOMAIN");
    expect(mcpProfile.bitmask & BIT_HAS_MCP).toBe(BIT_HAS_MCP);
  });
});

describe("steps parser gap closure", () => {
  test("extrai commandLine completo, targetPath e isError (status/error_details/exit code)", () => {
    const longCmd = `wsl bash -lc "echo ${"x".repeat(140)} && bun test"`;
    const runFailPayload = buildStepPayload(
      "run_command",
      { CommandLine: longCmd },
      "Command exited with code 1.\nOutput...",
    );
    const runFail = parseToolStep(1, 132, 3, false, runFailPayload)!;
    expect(runFail.commandLine).toBe(longCmd);
    expect(runFail.isError).toBe(true);

    const runOkPayload = buildStepPayload(
      "run_command",
      { CommandLine: "bun test" },
      "Command exited with code 0.",
    );
    const runOk = parseToolStep(2, 132, 3, false, runOkPayload)!;
    expect(runOk.isError).toBe(false);

    const editPayload = buildStepPayload("edit_file", { Path: "c:\\Repo\\src\\a.ts", Target: "a", Replacement: "b" });
    const editStep = parseToolStep(3, 132, 7, true, editPayload)!;
    expect(editStep.targetPath).toBe("c:\\Repo\\src\\a.ts");
    expect(editStep.isError).toBe(true);

    const writePayload = buildStepPayload("write_file", { Path: "c:\\Repo\\src\\b.ts", Content: "hi" });
    const writeStep = parseToolStep(4, 132, 5, false, writePayload)!;
    expect(writeStep.targetPath).toBe("c:\\Repo\\src\\b.ts");
    expect(writeStep.isError).toBe(false);
  });
});

describe("minePatterns core", () => {
  test("filtra subagentes, fecha soma Tabela 1, detecta co-edições, cadeias e Sonda Implícita T1-T3", () => {
    const ws = ["C:/Repo/Alpha"];
    const wsAltCase = ["c:\\repo\\alpha"];

    // 3 Baseline NO_WORKSPACE sessions (5 turns, T0 >= 10_000 -> median = 10_000)
    const makeNoWs = (id: string, t0: number) =>
      makeSession(
        id,
        [],
        [
          makeTurn(0, t0, 0, [1]),
          makeTurn(1, 1_000, t0, [2]),
          makeTurn(2, 1_000, t0 + 1_000, [3]),
          makeTurn(3, 1_000, t0 + 2_000, [4]),
          makeTurn(4, 1_000, t0 + 3_000, [5]),
        ],
        [makeTool(1, "read_file", { targetPath: "/tmp/a.txt", genIdxRef: 0 })],
      );
    const noWs1 = makeNoWs("no-ws-1", 10_000);
    const noWs2 = makeNoWs("no-ws-2", 10_000);
    const noWs3 = makeNoWs("no-ws-3", 12_000);

    // Subagent session (must be excluded by default)
    const subSession = makeSession(
      "sub-1",
      ws,
      [
        makeTurn(0, 30_000, 0, [1]),
        makeTurn(1, 1_000, 30_000, [2]),
        makeTurn(2, 1_000, 31_000, [3]),
        makeTurn(3, 1_000, 32_000, [4]),
        makeTurn(4, 1_000, 33_000, [5]),
      ],
      [makeTool(1, "call_mcp_tool", { genIdxRef: 0 })],
      { parentConversationId: "root-1" },
    );

    // Low-turn session (discarded)
    const shortSession = makeSession(
      "short-1",
      ws,
      [makeTurn(0, 20_000, 0, []), makeTurn(1, 1_000, 20_000, [])],
      [],
    );

    // Helper to build 3 root sessions in Alpha (same workspace despite case/slash diff)
    const buildRootSession = (id: string, useAltCase: boolean, hasProbeReads: boolean) => {
      const rootWs = useAltCase ? wsAltCase : ws;
      const tools: ToolStepRecord[] = [];
      let sIdx = 1;
      if (hasProbeReads) {
        // 5 reads across turnIndex 1..3 (steps executed in genIdx 0, 1, 2 -> precedingTools of turns 1, 2, 3)
        for (let r = 0; r < 2; r++) {
          tools.push(
            makeTool(sIdx++, "read_file", { targetPath: `C:\\Repo\\Alpha\\src\\core.ts`, genIdxRef: 0 }),
          );
        }
        for (let r = 0; r < 2; r++) {
          tools.push(
            makeTool(sIdx++, "read_file", { targetPath: `C:\\Repo\\Alpha\\src\\util_${r}.ts`, genIdxRef: 1 }),
          );
        }
        tools.push(
          makeTool(sIdx++, "read_file", { targetPath: `C:\\Repo\\Alpha\\src\\types.ts`, genIdxRef: 2 }),
        );
        // Transient brain read should not break or pollute Table 4B
        tools.push(
          makeTool(sIdx++, "read_file", {
            targetPath: "C:\\Users\\bruno\\.gemini\\antigravity\\brain\\aaaa1111\\notes.md",
            genIdxRef: 2,
          }),
        );
      }

      // Edit pair: src/a.ts + src/b.ts + brain artifact (excluded from Table 3)
      const editGen = 3;
      tools.push(makeTool(sIdx++, "edit_file", { targetPath: "c:/repo/alpha/src/a.ts", genIdxRef: editGen }));
      tools.push(makeTool(sIdx++, "write_file", { targetPath: "c:/repo/alpha/src/b.ts", genIdxRef: editGen }));
      tools.push(
        makeTool(sIdx++, "write_file", {
          targetPath: "/home/bruno/.gemini/antigravity/brain/1111/artifact.md",
          genIdxRef: editGen,
        }),
      );

      // Collapsed command chain: git status -> git status -> bun test -> git diff
      tools.push(makeTool(sIdx++, "run_command", { commandLine: "git status --short", genIdxRef: 3 }));
      tools.push(makeTool(sIdx++, "run_command", { commandLine: "git status", genIdxRef: 3 }));
      tools.push(makeTool(sIdx++, "run_command", { commandLine: "bun test", genIdxRef: 3 }));
      tools.push(
        makeTool(sIdx++, "run_command", {
          commandLine: "git diff",
          genIdxRef: 3,
          isError: true,
        }),
      );

      const turns: GenTurnTelemetry[] = [
        makeTurn(0, 25_000, 0, tools.filter((t) => t.genIdxRef === 0).map((t) => t.stepIdx)),
        makeTurn(1, 2_000, 25_000, tools.filter((t) => t.genIdxRef === 1).map((t) => t.stepIdx)),
        makeTurn(2, 2_000, 27_000, tools.filter((t) => t.genIdxRef === 2).map((t) => t.stepIdx)),
        makeTurn(3, 2_000, 29_000, tools.filter((t) => t.genIdxRef === 3).map((t) => t.stepIdx)),
        makeTurn(4, 3_000, 31_000, []),
      ];

      return makeSession(id, rootWs, turns, tools);
    };

    const s1 = buildRootSession("root-1", false, true);
    const s2 = buildRootSession("root-2", true, true);
    const s3 = buildRootSession("root-3", false, false);

    const report = minePatterns([noWs1, noWs2, noWs3, subSession, shortSession, s1, s2, s3], {
      minTurns: 5,
    });

    expect(report.header.validSessions).toBe(6);
    expect(report.header.discardedLowTurns).toBe(1);
    expect(report.header.subagentsIgnored).toBe(1);
    expect(report.header.baselineT0).toBe(10_000);
    expect(report.header.baselineOrigin).toContain("NO_WORKSPACE");
    expect(report.header.filteredSessions.length).toBe(6);

    // Exact closure in Table 1
    const sumSessions = report.idleTaxMatrix.reduce((a, r) => a + r.sessions, 0);
    const sumTurns = report.idleTaxMatrix.reduce((a, r) => a + r.turns, 0);
    expect(sumSessions).toBe(report.header.validSessions);
    expect(sumTurns).toBe(report.header.validTurns);

    // Alpha rows merged across C:/ and c:\
    const alphaRow = report.idleTaxMatrix.find((r) => r.workspaceLabel === "Alpha")!;
    expect(alphaRow.sessions).toBe(3);
    expect(alphaRow.profile).toBe("CODE_ENG");
    expect(alphaRow.pctMcpZero).toBe(1);
    // Each Alpha session: idleT0 = 15,000; turn 0 fresh (1 * 15k), turns 1..4 cached (4 * 15k = 60k)
    expect(alphaRow.idleFreshEst).toBe(45_000);
    expect(alphaRow.idleCacheEst).toBe(180_000);

    // Co-edited pairs: src/a.ts + src/b.ts in 3 sessions; brain artifact excluded
    expect(report.coEditedPairs.length).toBe(1);
    expect(report.coEditedPairs[0]!.fileA).toBe("src/a.ts");
    expect(report.coEditedPairs[0]!.fileB).toBe("src/b.ts");
    expect(report.coEditedPairs[0]!.sessions).toBe(3);

    // Collapsed chains: git status -> bun test (full) -> git diff (trigram + bigrams) in 3 sessions
    expect(
      report.topCommandChains.some(
        (c) => c.chain === "git status → bun test (full) → git diff" && c.sessions === 3,
      ),
    ).toBe(true);
    expect(report.topCommands.find((c) => c.command === "git diff")?.errors).toBe(3);

    // Passo 0 & Implicit Probe: s1 and s2 have >=5 reads in T1-T3 before edit_file
    const probeAlpha = report.earlyProbeByWorkspace.find((w) => w.workspaceLabel === "Alpha")!;
    expect(probeAlpha.implicitProbeSessions).toBe(2);
    expect(probeAlpha.earlyReadAuc).toBeGreaterThan(0);

    // Top early reads: src/core.ts appears in 2 sessions with 4 total reads, brain artifact excluded
    expect(report.topEarlyReads[0]!.filePath).toBe("src/core.ts");
    expect(report.topEarlyReads[0]!.readsT1T3).toBe(4);
    expect(report.topEarlyReads.some((f) => f.filePath.includes(".gemini/antigravity/brain"))).toBe(false);

    // Markdown formatter smoke check
    const md = formatMineReportMd(report);
    expect(md).toContain("Tabela 1 — Matriz de Ociosidade de Tools & Imposto Estimado de Prefixo");
    expect(md).toContain("Tabela 2 — Top 20 Comandos Normalizados");
    expect(md).toContain("Subtabela 2B — Cadeias Repetitivas de Comandos");
    expect(md).toContain("Tabela 3 — Top 15 Pares de Arquivos Co-Editados");
    expect(md).toContain("Tabela 4 — Raio-X de Passo 0 & Subagentes");
    expect(md).toContain("Tabela 5 — Placar por Sessão");
    expect(md).toContain("Sessões filtradas");
  });
});
