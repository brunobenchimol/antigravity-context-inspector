import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "../src/cli/args.ts";
import { formatCommandHelp, formatMainHelp } from "../src/cli/help.ts";

function createSyntheticSummariesDb(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        parent_conversation_id TEXT
      );
    `);
    db.query(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      "syn00001-aaaa-bbbb-cccc-000000000001",
      "Synthetic Session",
      4,
      "2026-12-30T10:00:00.000Z",
      JSON.stringify(["file:///repo/synthetic"]),
      "",
    );
  } finally {
    db.close();
  }
}

describe("CLI parseArgs, help & doctor", () => {
  test("supports --flag=value for all value flags and preserves boolean flags", () => {
    const parsed = parseArgs([
      "mine",
      "pos-arg",
      "--workspace=my-repo",
      "--model=helium",
      "--last=25",
      "--format=json",
      "--data-dir=/virtual/agy",
      "--min-turns=3",
      "--days=7",
      "--baseline-t0=18000",
      "--domain-path=src/core",
      "--sessions=aaa11111,bbb22222,aaa11111",
      "--mine",
      "--expand-inline-scripts",
      "--subagents",
      "--with-subagents",
      "--include-subagents",
      "--help",
    ]);

    expect(parsed.cmd).toBe("mine");
    expect(parsed.positional).toEqual(["pos-arg"]);
    expect(parsed.flags.workspace).toBe("my-repo");
    expect(parsed.flags.model).toBe("helium");
    expect(parsed.flags.last).toBe(25);
    expect(parsed.flags.limit).toBe(25);
    expect(parsed.flags.hasExplicitLast).toBe(true);
    expect(parsed.flags.format).toBe("json");
    expect(parsed.flags.dataDir).toBe("/virtual/agy");
    expect(parsed.flags.minTurns).toBe(3);
    expect(parsed.flags.days).toBe(7);
    expect(parsed.flags.baselineT0).toBe(18_000);
    expect(parsed.flags.domainPath).toBe("src/core");
    expect(parsed.flags.sessions).toEqual(["aaa11111", "bbb22222"]);
    expect(parsed.flags.mine).toBe(true);
    expect(parsed.flags.expandInlineScripts).toBe(true);
    expect(parsed.flags.subagents).toBe(true);
    expect(parsed.flags.withSubagents).toBe(true);
    expect(parsed.flags.includeSubagents).toBe(true);
    expect(parsed.flags.help).toBe(true);

    const limitParsed = parseArgs(["sessions", "--limit=12", "--format", "json"]);
    expect(limitParsed.flags.last).toBe(12);
    expect(limitParsed.flags.limit).toBe(12);
    expect(limitParsed.flags.format).toBe("json");
  });

  test("documents --max-idle / --include-subagents in watch help and --format in doctor help", () => {
    const watchHelp = formatCommandHelp("watch");
    expect(watchHelp).toContain("--max-idle");
    expect(watchHelp).toContain("--include-subagents");

    const mainHelp = formatMainHelp();
    expect(mainHelp).toContain("--max-idle");
    expect(mainHelp).toContain("--include-subagents");

    const doctorHelp = formatCommandHelp("doctor");
    expect(doctorHelp).toContain("--format");
  });

  test("doctor --format=json handles valid and missing data directories cleanly", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "agy-ctx-doctor-test-"));
    try {
      const validDir = join(tmpRoot, "valid");
      const emptyDir = join(tmpRoot, "empty");
      const emptyHome = join(tmpRoot, "empty-home");
      mkdirSync(join(validDir, "conversations"), { recursive: true });
      mkdirSync(emptyDir, { recursive: true });
      mkdirSync(emptyHome, { recursive: true });
      createSyntheticSummariesDb(join(validDir, "conversation_summaries.db"));

      const isolatedEnv = {
        ...process.env,
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        AG_DATA_DIR: "",
        PATH: "",
      };

      const okRun = Bun.spawnSync(
        [process.execPath, "run", "src/cli/index.ts", "doctor", `--data-dir=${validDir}`, "--format=json"],
        { cwd: process.cwd(), env: isolatedEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(okRun.exitCode).toBe(0);
      const okJson = JSON.parse(new TextDecoder().decode(okRun.stdout)) as {
        candidates: Array<{ source: string; rootDir: string; hasSummariesDb: boolean }>;
        selected: string | null;
        summaryCount: number;
        error?: string;
      };
      expect(okJson.selected).toBe(validDir);
      expect(okJson.summaryCount).toBe(1);
      expect(okJson.error).toBeUndefined();
      expect(okJson.candidates.some((c) => c.source === "flag" && c.hasSummariesDb)).toBe(true);

      const failRun = Bun.spawnSync(
        [process.execPath, "run", "src/cli/index.ts", "doctor", `--data-dir=${emptyDir}`, "--format=json"],
        { cwd: process.cwd(), env: isolatedEnv, stdout: "pipe", stderr: "pipe" },
      );
      expect(failRun.exitCode).toBe(1);
      const failJson = JSON.parse(new TextDecoder().decode(failRun.stdout)) as {
        candidates: Array<{ source: string; hasSummariesDb: boolean }>;
        selected: string | null;
        summaryCount: number;
        error?: string;
      };
      expect(failJson.selected).toBeNull();
      expect(failJson.summaryCount).toBe(0);
      expect(typeof failJson.error).toBe("string");
      expect(failJson.error?.length).toBeGreaterThan(0);
      expect(new TextDecoder().decode(failRun.stderr)).toBe("");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
