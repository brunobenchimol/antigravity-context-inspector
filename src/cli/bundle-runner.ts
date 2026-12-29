import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  buildBundleBaseName,
  buildBundleDocument,
  resolveBundleFamily,
} from "../core/bundle.ts";
import {
  buildBundleFiles,
  renderSingleFileMarkdown,
  stringifyBundleDocument,
} from "../core/bundle-markdown.ts";
import type { MineSessionInput } from "../core/mine.ts";
import { createZipArchive } from "../core/zip-writer.ts";
import { loadSessionSummaries } from "../storage/bun-sqlite.ts";
import { discoverAntigravityPaths } from "../storage/discovery.ts";
import { parsePositiveInt } from "./args.ts";
import { loadMineSessionInput, resolveSessionSummariesForIds } from "./mine-runner.ts";

export type BundleOutputMode = "stdout" | "single-file" | "zip" | "dir";

export interface BundleCliOptions {
  query: string;
  mode: BundleOutputMode;
  format: "md" | "json";
  toPath?: string;
  compact: boolean;
  noClimb: boolean;
  dataDir?: string;
  baselineT0?: number;
  domainPath?: string;
  help: boolean;
}

const fmtKb = (bytes: number): string => `${(bytes / 1024).toFixed(1)} KB`;

function readInspectorVersion(): string {
  try {
    const pkgPath = join(import.meta.dir, "..", "..", "package.json");
    if (existsSync(pkgPath)) {
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string" && parsed.version.trim()) {
        return parsed.version.trim();
      }
    }
  } catch {
    // Fallback below when running bundled without package.json
  }
  return "dev";
}

/** Parses CLI arguments following the `bundle` command token. */
export function parseBundleArgs(argv: readonly string[]): BundleCliOptions {
  const args = argv[0] === "bundle" ? argv.slice(1) : argv;
  const positional: string[] = [];
  let singleFile = false;
  let zip = false;
  let dir = false;
  let format: "md" | "json" = "md";
  let toPath: string | undefined;
  let compact = false;
  let noClimb = false;
  let dataDir: string | undefined;
  let baselineT0: number | undefined;
  let domainPath: string | undefined;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--single-file") {
      singleFile = true;
    } else if (arg === "--zip") {
      zip = true;
    } else if (arg === "--dir") {
      dir = true;
    } else if (arg === "--compact") {
      compact = true;
    } else if (arg === "--no-climb") {
      noClimb = true;
    } else if ((arg === "--to" || arg.startsWith("--to=")) && (arg.includes("=") || args[i + 1])) {
      toPath = arg.startsWith("--to=") ? arg.slice("--to=".length) : args[++i]!;
    } else if ((arg === "--format" || arg.startsWith("--format=")) && (arg.includes("=") || args[i + 1])) {
      const val = (arg.startsWith("--format=") ? arg.slice("--format=".length) : args[++i]!).toLowerCase();
      if (val !== "md" && val !== "json") {
        throw new Error(`Formato inválido para --format: "${val}". Use "md" ou "json".`);
      }
      format = val;
    } else if ((arg === "--data-dir" || arg.startsWith("--data-dir=")) && (arg.includes("=") || args[i + 1])) {
      dataDir = arg.startsWith("--data-dir=") ? arg.slice("--data-dir=".length) : args[++i]!;
    } else if (
      (arg === "--baseline-t0" || arg.startsWith("--baseline-t0=")) &&
      (arg.includes("=") || args[i + 1])
    ) {
      const raw = arg.startsWith("--baseline-t0=") ? arg.slice("--baseline-t0=".length) : args[++i]!;
      const n = parsePositiveInt(raw, 0);
      if (n > 0) baselineT0 = n;
    } else if (
      (arg === "--domain-path" || arg.startsWith("--domain-path=")) &&
      (arg.includes("=") || args[i + 1])
    ) {
      domainPath = arg.startsWith("--domain-path=") ? arg.slice("--domain-path=".length) : args[++i]!;
    } else if (arg.startsWith("-")) {
      throw new Error(`Opção desconhecida para bundle: "${arg}". Use "agy-ctx help bundle".`);
    } else {
      positional.push(arg);
    }
  }

  const chosenModes: string[] = [];
  if (singleFile) chosenModes.push("--single-file");
  if (zip) chosenModes.push("--zip");
  if (dir) chosenModes.push("--dir");
  if (chosenModes.length > 1) {
    throw new Error(
      `Modos de saída mutuamente exclusivos: ${chosenModes.join(", ")}. Escolha apenas um entre --single-file, --zip ou --dir.`,
    );
  }

  const mode: BundleOutputMode = singleFile ? "single-file" : zip ? "zip" : dir ? "dir" : "stdout";
  return {
    query: positional[0] ?? "",
    mode,
    format,
    toPath,
    compact,
    noClimb,
    dataDir,
    baselineT0,
    domainPath,
    help,
  };
}

/** Resolves the exact target file or directory path for a bundle output mode. */
export function resolveBundleOutputPath(
  mode: Exclude<BundleOutputMode, "stdout">,
  format: "md" | "json",
  toPath: string | undefined,
  rootSessionId: string,
): string {
  const baseName = buildBundleBaseName(rootSessionId);
  const dest = toPath?.trim() || ".";
  const lower = dest.toLowerCase();

  if (mode === "single-file") {
    if (lower.endsWith(".md") || lower.endsWith(".json")) return resolve(dest);
    const ext = format === "json" ? ".json" : ".md";
    return resolve(dest, `${baseName}${ext}`);
  }

  if (mode === "zip") {
    if (lower.endsWith(".zip")) return resolve(dest);
    return resolve(dest, `${baseName}.zip`);
  }

  return resolve(dest, baseName);
}

/** Executes the `bundle` command end-to-end strictly read-only on Antigravity storage. */
export function runBundleCommand(opts: BundleCliOptions): void {
  if (!opts.query) {
    throw new Error("Informe o conversation_id (ou prefixo) para empacotar. Use \"agy-ctx help bundle\".");
  }

  const paths = discoverAntigravityPaths(opts.dataDir);
  const { sessions, childrenByParent } = loadSessionSummaries(paths.summariesDb);
  const matches = resolveSessionSummariesForIds(paths.conversationsDir, sessions, [opts.query]);
  const requestedSummary = matches[0];
  if (!requestedSummary) {
    throw new Error(`Sessão não encontrada: ${opts.query}`);
  }

  const family = resolveBundleFamily(sessions, childrenByParent, requestedSummary, {
    noClimb: opts.noClimb,
  });

  const parentInput = loadMineSessionInput(paths.conversationsDir, family.rootSummary, {
    allowZeroTurns: true,
  });
  if (!parentInput) {
    throw new Error(`Sessão raiz ilegível ou sem banco .db: ${family.rootSessionId}`);
  }

  const descendantInputs: MineSessionInput[] = [];
  for (const childSummary of family.descendantSummaries) {
    try {
      const childInput = loadMineSessionInput(paths.conversationsDir, childSummary, {
        allowZeroTurns: true,
      });
      if (childInput) {
        descendantInputs.push(childInput);
      } else {
        console.error(`Aviso: subagente sem banco legível ignorado: ${childSummary.conversationId.slice(0, 8)}`);
      }
    } catch {
      console.error(`Aviso: erro ao ler subagente ignorado: ${childSummary.conversationId.slice(0, 8)}`);
    }
  }

  const doc = buildBundleDocument({
    requestedSessionId: family.requestedSessionId,
    rootSessionId: family.rootSessionId,
    climbedToParent: family.climbedToParent,
    inspectorVersion: readInspectorVersion(),
    compact: opts.compact,
    parentInput,
    descendantInputs,
    depthById: family.depthById,
    parentById: family.parentById,
    baselineT0Override: opts.baselineT0,
    domainPath: opts.domainPath,
  });

  if (opts.mode === "stdout") {
    const out = opts.format === "json" ? stringifyBundleDocument(doc) : renderSingleFileMarkdown(doc);
    console.log(out);
    return;
  }

  const encoder = new TextEncoder();
  const targetPath = resolveBundleOutputPath(opts.mode, opts.format, opts.toPath, doc.meta.rootSessionId);
  const climbInfo = doc.meta.climbedToParent
    ? ` (auto-climb: ${doc.meta.requestedSessionId.slice(0, 8)} → ${doc.meta.rootShortId})`
    : "";

  if (opts.mode === "single-file") {
    const content = opts.format === "json" ? stringifyBundleDocument(doc) : renderSingleFileMarkdown(doc);
    const bytes = encoder.encode(content).byteLength;
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf8");
    console.log(
      `Bundle gravado: ${targetPath}\nSessões: ${doc.meta.totalSessions}${climbInfo} | Modo: ${doc.meta.compact ? "compact" : "full"} | Arquivos: 1 | Tamanho: ${fmtKb(bytes)}`,
    );
    return;
  }

  const files = buildBundleFiles(doc);
  const totalRawBytes = files.reduce((acc, f) => acc + f.bytes, 0);

  if (opts.mode === "dir") {
    mkdirSync(targetPath, { recursive: true });
    for (const f of files) {
      writeFileSync(join(targetPath, f.name), f.content, "utf8");
    }
    console.log(
      `Bundle gravado: ${targetPath}\nSessões: ${doc.meta.totalSessions}${climbInfo} | Modo: ${doc.meta.compact ? "compact" : "full"} | Arquivos: ${files.length} | Tamanho: ${fmtKb(totalRawBytes)}`,
    );
    return;
  }

  const zipBytes = createZipArchive(files.map((f) => ({ name: f.name, content: f.content })));
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, zipBytes);
  console.log(
    `Bundle gravado: ${targetPath}\nSessões: ${doc.meta.totalSessions}${climbInfo} | Modo: ${doc.meta.compact ? "compact" : "full"} | Arquivos: ${files.length} | Tamanho: ${fmtKb(zipBytes.byteLength)} (descompactado: ${fmtKb(totalRawBytes)})`,
  );
}
