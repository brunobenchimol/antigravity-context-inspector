import { describe, expect, test } from "bun:test";
import { analyzeSession } from "../src/core/analyzer.ts";
import { analyzeContextBreakdown } from "../src/core/context-breakdown.ts";
import type { GenTurnTelemetry } from "../src/core/gen-metadata.ts";
import {
  buildInlineScriptsReport,
  classifyInlineScriptSubcategory,
  compactInlineCommand,
  extractInlineScriptEvents,
  hasRealGitCommit,
  isInlineScriptBucket,
  type InlineScriptSubcategory,
} from "../src/core/inline-scripts.ts";
import { DEFAULT_CONTEXT_LIMIT } from "../src/core/live-metrics.ts";
import { normalizeCommandLine } from "../src/core/mine-command.ts";
import { minePatterns, type MineSessionInput } from "../src/core/mine.ts";
import { buildSessionHygiene } from "../src/core/session-hygiene.ts";
import type { ToolStepRecord } from "../src/core/steps.ts";
import { parseArgs } from "../src/cli/args.ts";
import { formatInspectInlineScriptsMd, formatMineInlineScriptsMd } from "../src/cli/inline-scripts-formatter.ts";
import { formatMineReportMd } from "../src/cli/mine-formatter.ts";
import type { SessionSummary } from "../src/storage/driver.ts";

function makeTurn(genIdx: number): GenTurnTelemetry {
  return {
    genIdx,
    stepIndices: [genIdx * 2 + 1],
    modelId: "gemini-3.8-flash",
    modelLabel: "Gemini 3.8 Flash",
    freshInputTokens: 20_000,
    cacheReadTokens: genIdx > 0 ? 18_000 : 0,
    totalInputTokens: genIdx > 0 ? 38_000 : 20_000,
    totalOutputTokens: 400,
    thinkingTokens: 200,
    replyTokens: 200,
    estimatedContextTokens: 20_000,
    contextLimitTokens: DEFAULT_CONTEXT_LIMIT,
    latencyMs: 900,
    ttftMs: 200,
  };
}

function makeRunCmd(
  stepIdx: number,
  commandLine: string,
  opts: { genIdxRef?: number | null; isError?: boolean } = {},
): ToolStepRecord {
  return {
    stepIdx,
    stepType: 132,
    status: opts.isError ? 4 : 3,
    hasError: Boolean(opts.isError),
    isError: Boolean(opts.isError),
    callId: `call_${stepIdx}`,
    toolName: "run_command",
    target: commandLine.slice(0, 80),
    commandLine,
    argsBytes: commandLine.length + 20,
    resultBytes: 256,
    payloadBytes: commandLine.length + 300,
    spilledToDisk: false,
    createdAtMs: 1_766_600_000_000 + stepIdx * 1_000,
    completedAtMs: 1_766_600_000_500 + stepIdx * 1_000,
    genIdxRef: opts.genIdxRef === undefined ? Math.floor(stepIdx / 2) : opts.genIdxRef,
  };
}

function makeSummary(id: string, title = "Inline Test"): SessionSummary {
  return {
    conversationId: id,
    title,
    stepCount: 10,
    lastModifiedTime: "2026-12-25T12:00:00.000Z",
    workspaceUris: ["/workspace/proj"],
    parentConversationId: "",
  };
}

describe("inline-scripts pure engine (SPEC 0012 Bloco B)", () => {
  test("classifies all 9 subcategories deterministically", () => {
    const cases: Array<{ cmd: string; bucket?: string; expected: InlineScriptSubcategory; gitCommit?: boolean }> = [
      { cmd: `bun -e "console.log(1 + 1)"`, expected: "eval:js_ts" },
      { cmd: `node -e "console.log(process.version)"`, expected: "eval:js_ts" },
      { cmd: `$x = 1; tsx -e "console.log('hi')"`, expected: "eval:js_ts" },
      { cmd: `python3 -c "import sys; print(sys.version)"`, expected: "eval:python" },
      { cmd: `$x = 1; py -c "print(42)"`, expected: "eval:python" },
      { cmd: `$st = git status --short; Write-Output $st`, expected: "ps:git_chained", gitCommit: false },
      { cmd: `$msg = @'\nfeat: test\n'@; git commit -m $msg`, expected: "ps:git_chained", gitCommit: true },
      { cmd: `$ref = git rev-parse v2.0.0^{commit}; Write-Host $ref`, expected: "ps:git_chained", gitCommit: false },
      { cmd: `$body = @'\nline 1\nline 2\n'@\nWrite-Host $body`, expected: "ps:here_string" },
      { cmd: `Get-ChildItem -Recurse -Filter *.ts | Select-Object FullName`, expected: "ps:search_inventory" },
      { cmd: `ls src -Recurse | Where-Object { $_.Length -gt 10 }`, expected: "ps:search_inventory" },
      { cmd: `Get-Content src/app.ts -TotalCount 40`, expected: "ps:file_read" },
      { cmd: `$txt = [IO.File]::ReadAllText('a.txt')`, expected: "ps:file_read" },
      { cmd: `Remove-Item -Force tmp.log`, expected: "ps:file_mutate" },
      { cmd: `[System.IO.File]::WriteAllText('out.txt', 'hello')`, bucket: "ps:inline_script", expected: "ps:file_mutate" },
      { cmd: `foreach ($f in $files) { Write-Host $f }`, expected: "ps:control_flow" },
      { cmd: `$count = 42`, expected: "ps:control_flow" },
      { cmd: `Write-Host "plain inline fallback"`, expected: "shell:other_inline" },
    ];

    for (const tc of cases) {
      const bucket = tc.bucket ?? normalizeCommandLine(tc.cmd);
      expect(isInlineScriptBucket(bucket)).toBe(true);
      const res = classifyInlineScriptSubcategory(tc.cmd, bucket);
      expect(res.subcategory).toBe(tc.expected);
      if (tc.gitCommit !== undefined) {
        expect(res.hasGitCommit).toBe(tc.gitCommit);
      }
    }
  });

  test("enforces priority: eval:js_ts and eval:python take precedence over ps:here_string", () => {
    const bunWithHereString = `$code = @'\nconst x = 1;\nconsole.log(x);\n'@\nbun -e $code`;
    const pyWithHereString = `$code = @"\nimport json\nprint(json.dumps({}))\n"@\npython3 -c $code`;

    expect(classifyInlineScriptSubcategory(bunWithHereString, normalizeCommandLine(bunWithHereString)).subcategory).toBe(
      "eval:js_ts",
    );
    expect(classifyInlineScriptSubcategory(pyWithHereString, normalizeCommandLine(pyWithHereString)).subcategory).toBe(
      "eval:python",
    );
  });

  test("distinguishes real git commit from refspecs like v2.0.0^{commit}", () => {
    expect(hasRealGitCommit(`$m = "ok"; git commit -m $m`)).toBe(true);
    expect(hasRealGitCommit(`git -C /repo commit --amend --no-edit`)).toBe(true);
    expect(hasRealGitCommit(`powershell -Command "git commit -m 'msg'"`)).toBe(true);
    expect(hasRealGitCommit(`$sha = git rev-parse v2.0.0^{commit}`)).toBe(false);
    expect(hasRealGitCommit(`$diff = git diff v1.0.0^{commit}..HEAD`)).toBe(false);
    expect(hasRealGitCommit(`$tag = "v2.0.0^{commit}"; git show $tag`)).toBe(false);
  });

  test("compactInlineCommand folds here-strings, collapses newlines to ↵, and truncates at 140 chars", () => {
    const withHere = `$msg = @'\nline one\nline two\nline three\n'@\n\n  git   commit  -m   $msg  `;
    const compacted = compactInlineCommand(withHere);
    expect(compacted).toBe("$msg = <here-string: 3 lines> ↵ git commit -m $msg");
    expect(compacted.length).toBeLessThanOrEqual(140);

    const doubleQuotedHere = `$doc = @"\na\nb\n"@\nSet-Content x.txt $doc`;
    expect(compactInlineCommand(doubleQuotedHere)).toBe("$doc = <here-string: 2 lines> ↵ Set-Content x.txt $doc");

    const veryLong = `$payload = "${"a".repeat(220)}"\nWrite-Host $payload`;
    const truncated = compactInlineCommand(veryLong);
    expect(truncated.length).toBeLessThanOrEqual(140);
    expect(truncated.endsWith("…")).toBe(true);
  });

  test("single-session inspect drilldown filters non-inline cmds, preserves turn order, and caps detail at 30 rows", () => {
    const steps: ToolStepRecord[] = [
      makeRunCmd(1, "git status", { genIdxRef: 0 }), // NOT inline (emitted T0 -> injected T1)
      makeRunCmd(2, "bun test", { genIdxRef: 0 }), // NOT inline (emitted T0 -> injected T1)
      makeRunCmd(101, `$ref = git rev-parse v2.0.0^{commit}`, { genIdxRef: 1 }), // emitted T1 -> injected T2
      makeRunCmd(201, `$m = @'\nfeat: x\n'@; git commit -m $m`, { genIdxRef: 2, isError: true }), // emitted T2 -> injected T3
      makeRunCmd(301, `bun -e "console.log('ok')"`, { genIdxRef: 3 }), // emitted T3 -> injected T4
    ];
    for (let i = 0; i < 30; i++) {
      const emitTurn = 4 + (i % 3); // 4, 5, 6 -> injected into 5, 6, 7
      steps.push(makeRunCmd(emitTurn * 100 + 1 + i, `Get-Content file_${i}.txt`, { genIdxRef: emitTurn }));
    }

    const analysis = analyzeSession(
      { conversationId: "sess-inspect-1", title: "Inspect Inline", lastModifiedTime: "2026-12-25T12:00:00Z" },
      [0, 1, 2, 3, 4, 5, 6, 7].map((idx) => ({
        ...makeTurn(idx),
        stepIndices: [idx * 100 + 1],
        freshInputTokens: 20_000,
        cacheReadTokens: idx * 2_000,
        totalInputTokens: 20_000 + idx * 2_000,
      })),
      steps,
    );

    const events = extractInlineScriptEvents({
      sessionId: "sess-inspect-1",
      analysis,
      toolSteps: steps,
      workspaceUris: ["/workspace/proj"],
    });
    expect(events).toHaveLength(33); // 35 total - 2 non-inline
    expect(events[0]!.subcategory).toBe("ps:git_chained");
    expect(events[0]!.hasGitCommit).toBe(false);
    expect(events[1]!.subcategory).toBe("ps:git_chained");
    expect(events[1]!.hasGitCommit).toBe(true);
    expect(events[1]!.isError).toBe(true);
    expect(events[2]!.subcategory).toBe("eval:js_ts");

    // Parity with Top 10 Maiores Injeções: injection turn (genIdx) matches event.turnIndex 1:1
    const injectionTurnByStep = new Map(analysis.topInjections.map((h) => [h.stepIdx, h.genIdx]));
    for (const ev of events) {
      const injTurn = injectionTurnByStep.get(ev.stepIdx);
      if (injTurn !== undefined) {
        expect(ev.turnIndex).toBe(injTurn);
      }
    }
    expect(events[0]!.turnIndex).toBe(2); // emitted by turn 1 -> injected into turn 2
    expect(events[1]!.turnIndex).toBe(3); // emitted by turn 2 -> injected into turn 3
    expect(events[2]!.turnIndex).toBe(4); // emitted by turn 3 -> injected into turn 4

    const report = buildInlineScriptsReport(events);
    expect(report.totalInlineCalls).toBe(33);
    expect(report.totalInlineErrors).toBe(1);
    expect(report.sessionCount).toBe(1);
    expect(report.groups[0]!.subcategory).toBe("ps:file_read");
    expect(report.groups[0]!.calls).toBe(30);
    expect(report.groups[1]!.subcategory).toBe("ps:git_chained");
    expect(report.groups[1]!.gitCommitCalls).toBe(1);
    expect(report.groups[1]!.turnRefs).toEqual([2, 3]);

    const md = formatInspectInlineScriptsMd(report);
    expect(md).toContain("## Drilldown de Scripts Inline");
    expect(md).toContain("| Subcategoria | Bucket | Calls | % | Erros | Turnos | Amostra Compactada |");
    expect(md).toContain("| T# | Subcategoria | Status | Comando Compactado |");
    expect(md).toContain("`ps:git_chained` *(git commit)*");
    expect(md).toContain("(+3 restantes)");
  });

  test("multi-session mine mode attaches inlineScripts only when --expand-inline-scripts is enabled", () => {
    const s1 = makeSummary("sess-mine-1111");
    const s2 = makeSummary("sess-mine-2222");

    const steps1 = [
      makeRunCmd(1, `Get-ChildItem -Recurse -Filter *.ts`, { genIdxRef: 0 }),
      makeRunCmd(2, `python3 -c "print(1)"`, { genIdxRef: 1, isError: true }),
    ];
    const steps2 = [
      makeRunCmd(1, `Get-ChildItem -File`, { genIdxRef: 0 }),
      makeRunCmd(2, `bun -e "console.log(1)"`, { genIdxRef: 1 }),
    ];

    const inputs: MineSessionInput[] = [
      {
        summary: s1,
        analysis: analyzeSession({ conversationId: s1.conversationId, title: s1.title, lastModifiedTime: s1.lastModifiedTime }, [0, 1].map(makeTurn), steps1),
        toolSteps: steps1,
      },
      {
        summary: s2,
        analysis: analyzeSession({ conversationId: s2.conversationId, title: s2.title, lastModifiedTime: s2.lastModifiedTime }, [0, 1].map(makeTurn), steps2),
        toolSteps: steps2,
      },
    ];

    const withoutFlag = minePatterns(inputs, { minTurns: 1 });
    expect(withoutFlag.inlineScripts).toBeUndefined();
    expect(formatMineReportMd(withoutFlag)).not.toContain("## Drilldown de Scripts Inline (GROUP BY)");

    const withFlag = minePatterns(inputs, { minTurns: 1, expandInlineScripts: true });
    expect(withFlag.inlineScripts).toBeDefined();
    expect(withFlag.inlineScripts!.totalInlineCalls).toBe(4);
    expect(withFlag.inlineScripts!.totalInlineErrors).toBe(1);
    expect(withFlag.inlineScripts!.sessionCount).toBe(2);
    expect(withFlag.inlineScripts!.groups[0]!.subcategory).toBe("ps:search_inventory");
    expect(withFlag.inlineScripts!.groups[0]!.sessionCount).toBe(2);

    const mineMd = formatMineReportMd(withFlag);
    expect(mineMd).toContain("## Drilldown de Scripts Inline (GROUP BY)");
    expect(mineMd).toContain("| Subcategoria | Bucket | Calls | % | Erros | Sessões | Amostra Compactada |");
    expect(mineMd).toContain("`ps:search_inventory`");
    expect(mineMd).toContain("`ps:inventory`");

    const emptyMd = formatMineInlineScriptsMd(buildInlineScriptsReport([]));
    expect(emptyMd).toContain("*(nenhum script inline detectado)*");
  });

  test("CLI parser recognizes --expand-inline-scripts and preserves mine-command / session-hygiene behavior", () => {
    const parsedInspect = parseArgs(["inspect", "abc123", "--mine", "--subagents", "--expand-inline-scripts", "--format", "json"]);
    expect(parsedInspect.cmd).toBe("inspect");
    expect(parsedInspect.flags.expandInlineScripts).toBe(true);
    expect(parsedInspect.flags.mine).toBe(true);
    expect(parsedInspect.flags.subagents).toBe(true);
    expect(parsedInspect.flags.format).toBe("json");

    const parsedMine = parseArgs(["mine", "--days", "5", "--expand-inline-scripts"]);
    expect(parsedMine.cmd).toBe("mine");
    expect(parsedMine.flags.days).toBe(5);
    expect(parsedMine.flags.expandInlineScripts).toBe(true);

    // Regression check: mine-command.ts buckets and session-hygiene.ts INLINE_SCRIPT_HEAVY thresholds remain untouched
    expect(normalizeCommandLine(`Get-ChildItem -Recurse`)).toBe("ps:inventory");
    expect(normalizeCommandLine(`$x = 1; git status`)).toBe("ps:inline_script");
    expect(normalizeCommandLine(`bun -e "1+1"`)).toBe("bun:inline_script");

    const fiveInlineSteps = [1, 2, 3, 4, 5].map((i) => makeRunCmd(i, `$v${i} = ${i}`, { genIdxRef: 0 }));
    const analysis = analyzeSession(
      { conversationId: "hyg-check", title: "Hygiene Check", lastModifiedTime: "2026-12-25T12:00:00Z" },
      [makeTurn(0), makeTurn(1)],
      fiveInlineSteps,
    );
    const breakdown = analyzeContextBreakdown({
      analysis,
      lastGenBlob: null,
      steps: fiveInlineSteps.map((st) => ({ stepIdx: st.stepIdx, stepType: st.stepType, toolStep: st })),
    });
    const hygiene = buildSessionHygiene(analysis, fiveInlineSteps, breakdown);
    const alert = hygiene.alerts.find((a) => a.code === "INLINE_SCRIPT_HEAVY");
    expect(alert?.severity).toBe("HIGH"); // 5/5 = 100% >= 50%
    expect(hygiene.commands.inlineScriptCalls).toBe(5);
  });
});
