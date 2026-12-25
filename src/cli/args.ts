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
    } else if (arg === "--mine") {
      flags.mine = true;
    } else if (arg === "--expand-inline-scripts") {
      flags.expandInlineScripts = true;
    } else if (arg === "--subagents" || arg === "--tree") {
      flags.subagents = true;
    } else if (arg === "--with-subagents") {
      flags.withSubagents = true;
    } else if ((arg === "--sessions" || arg.startsWith("--sessions=")) && (arg.includes("=") || argv[i + 1])) {
      const raw = arg.startsWith("--sessions=") ? arg.slice("--sessions=".length) : argv[++i]!;
      for (const part of raw.split(",")) {
        const trimmed = part.trim();
        if (trimmed && !flags.sessions.includes(trimmed)) flags.sessions.push(trimmed);
      }
    } else if (arg === "--workspace" && argv[i + 1]) {
      flags.workspace = argv[++i]!;
    } else if (arg === "--model" && argv[i + 1]) {
      flags.model = argv[++i]!;
    } else if ((arg === "--last" || arg === "--limit") && argv[i + 1]) {
      const n = parsePositiveInt(argv[++i], 10);
      flags.last = n;
      flags.limit = n;
      flags.hasExplicitLast = true;
    } else if (arg === "--format" && argv[i + 1]) {
      flags.format = argv[++i] === "json" ? "json" : "md";
    } else if (arg === "--data-dir" && argv[i + 1]) {
      flags.dataDir = argv[++i]!;
    } else if (arg === "--include-subagents") {
      flags.includeSubagents = true;
    } else if (arg === "--min-turns" && argv[i + 1]) {
      flags.minTurns = parsePositiveInt(argv[++i], 5);
    } else if (arg === "--days" && argv[i + 1]) {
      const n = parsePositiveInt(argv[++i], 0);
      if (n > 0) flags.days = n;
    } else if (arg === "--baseline-t0" && argv[i + 1]) {
      const n = parsePositiveInt(argv[++i], 0);
      if (n > 0) flags.baselineT0 = n;
    } else if (arg === "--domain-path" && argv[i + 1]) {
      flags.domainPath = argv[++i]!;
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  return { cmd: positional[0] ?? "help", positional: positional.slice(1), flags };
}

export function formatMainHelp(): string {
  return `Uso: agy-ctx <comando> [opções]

Comandos:
  workspaces                                      Lista workspaces e quantidade de sessões
  sessions [--workspace <filtro>] [--last 10]     Lista sessões filtradas com resumo de tokens
  inspect <conversation_id|prefixo> [--mine] [--subagents|--tree] [--expand-inline-scripts]
                                                  Curva detalhada, Pareto, janela, higiene, subagentes e scripts inline
  context [conversation_id|prefixo]               Composição da janela de contexto ativa (/context)
  report [--workspace <filtro>] [--last 10]       Relatório consolidado de baseline
  models [--workspace <filtro>] [--min-turns 5]   Comparativo Orchestrator vs. Modelo Fixo
  ttl-curve [--model <texto>] [--workspace <filtro>] [--limit <n>]
                                                  Curva empírica de TTL do Prompt Cache
  mine [--sessions <id1,id2>] [--with-subagents] [--expand-inline-scripts] [--workspace <all|nome>] [--min-turns 5] [--days <N>] [--baseline-t0 <N>] [--domain-path <substr>]
                                                  Mineração empírica de padrões de uso (use mine --help)
  watch [--interval 10] [--limit 5] [--workspace <filtro>] [--sessions <id1,id2>] [--once]
                                                  Radar ao vivo multi-sessão no terminal

Opções:
  --format md|json       Formato de saída (padrão: md)
  --data-dir <caminho>   Sobrescreve o diretório ~/.gemini/antigravity
  --include-subagents    Inclui subtrajetórias no filtro de sessões`;
}
