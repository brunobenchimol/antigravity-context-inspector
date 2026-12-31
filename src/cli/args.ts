export interface CliFlags {
  workspace: string;
  model: string;
  last: number;
  limit?: number;
  format: "md" | "json";
  dataDir?: string;
  includeSubagents: boolean;
  subagents: boolean;
  withSubagents: boolean;
  minTurns: number;
  hasExplicitLast: boolean;
  days?: number;
  baselineT0?: number;
  domainPath?: string;
  sessions: string[];
  mine: boolean;
  expandInlineScripts: boolean;
  help: boolean;
}

export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function readOptionalValue(
  argv: string[],
  idx: number,
  names: readonly string[],
): { matched: boolean; value?: string; nextIdx: number } {
  const arg = argv[idx]!;
  for (const name of names) {
    if (arg === name) {
      if (argv[idx + 1] !== undefined) {
        return { matched: true, value: argv[idx + 1]!, nextIdx: idx + 1 };
      }
      return { matched: true, value: undefined, nextIdx: idx };
    }
    const eqPrefix = `${name}=`;
    if (arg.startsWith(eqPrefix)) {
      return { matched: true, value: arg.slice(eqPrefix.length), nextIdx: idx };
    }
  }
  return { matched: false, nextIdx: idx };
}

export function parseArgs(argv: string[]): { cmd: string; positional: string[]; flags: CliFlags } {
  const positional: string[] = [];
  const flags: CliFlags = {
    workspace: "",
    model: "",
    last: 10,
    format: "md",
    includeSubagents: false,
    subagents: false,
    withSubagents: false,
    minTurns: 5,
    hasExplicitLast: false,
    sessions: [],
    mine: false,
    expandInlineScripts: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      flags.help = true;
      continue;
    }
    if (arg === "--mine") {
      flags.mine = true;
      continue;
    }
    if (arg === "--expand-inline-scripts") {
      flags.expandInlineScripts = true;
      continue;
    }
    if (arg === "--subagents" || arg === "--tree") {
      flags.subagents = true;
      continue;
    }
    if (arg === "--with-subagents") {
      flags.withSubagents = true;
      continue;
    }
    if (arg === "--include-subagents") {
      flags.includeSubagents = true;
      continue;
    }

    const sessionsFlag = readOptionalValue(argv, i, ["--sessions"]);
    if (sessionsFlag.matched) {
      i = sessionsFlag.nextIdx;
      if (sessionsFlag.value !== undefined) {
        for (const part of sessionsFlag.value.split(",")) {
          const trimmed = part.trim();
          if (trimmed && !flags.sessions.includes(trimmed)) flags.sessions.push(trimmed);
        }
      }
      continue;
    }

    const workspaceFlag = readOptionalValue(argv, i, ["--workspace"]);
    if (workspaceFlag.matched) {
      i = workspaceFlag.nextIdx;
      if (workspaceFlag.value !== undefined) flags.workspace = workspaceFlag.value;
      continue;
    }

    const modelFlag = readOptionalValue(argv, i, ["--model"]);
    if (modelFlag.matched) {
      i = modelFlag.nextIdx;
      if (modelFlag.value !== undefined) flags.model = modelFlag.value;
      continue;
    }

    const lastFlag = readOptionalValue(argv, i, ["--last", "--limit"]);
    if (lastFlag.matched) {
      i = lastFlag.nextIdx;
      if (lastFlag.value !== undefined) {
        const n = parsePositiveInt(lastFlag.value, 10);
        flags.last = n;
        flags.limit = n;
        flags.hasExplicitLast = true;
      }
      continue;
    }

    const formatFlag = readOptionalValue(argv, i, ["--format"]);
    if (formatFlag.matched) {
      i = formatFlag.nextIdx;
      if (formatFlag.value !== undefined) {
        flags.format = formatFlag.value === "json" ? "json" : "md";
      }
      continue;
    }

    const dataDirFlag = readOptionalValue(argv, i, ["--data-dir"]);
    if (dataDirFlag.matched) {
      i = dataDirFlag.nextIdx;
      if (dataDirFlag.value !== undefined) flags.dataDir = dataDirFlag.value;
      continue;
    }

    const minTurnsFlag = readOptionalValue(argv, i, ["--min-turns"]);
    if (minTurnsFlag.matched) {
      i = minTurnsFlag.nextIdx;
      if (minTurnsFlag.value !== undefined) flags.minTurns = parsePositiveInt(minTurnsFlag.value, 5);
      continue;
    }

    const daysFlag = readOptionalValue(argv, i, ["--days"]);
    if (daysFlag.matched) {
      i = daysFlag.nextIdx;
      if (daysFlag.value !== undefined) {
        const n = parsePositiveInt(daysFlag.value, 0);
        if (n > 0) flags.days = n;
      }
      continue;
    }

    const baselineFlag = readOptionalValue(argv, i, ["--baseline-t0"]);
    if (baselineFlag.matched) {
      i = baselineFlag.nextIdx;
      if (baselineFlag.value !== undefined) {
        const n = parsePositiveInt(baselineFlag.value, 0);
        if (n > 0) flags.baselineT0 = n;
      }
      continue;
    }

    const domainFlag = readOptionalValue(argv, i, ["--domain-path"]);
    if (domainFlag.matched) {
      i = domainFlag.nextIdx;
      if (domainFlag.value !== undefined) flags.domainPath = domainFlag.value;
      continue;
    }

    if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  return { cmd: positional[0] ?? "help", positional: positional.slice(1), flags };
}
