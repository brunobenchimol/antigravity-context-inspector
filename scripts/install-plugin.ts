import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";

const PLUGIN_NAME = "antigravity-context-inspector";
const SIDECAR_NAME = "monitor";

interface InstallCandidate {
  source: "flag" | "windows" | "windows-via-wsl" | "wsl-linux" | "linux" | "macos";
  geminiRoot: string;
  configDir: string;
  sessionDbCount: number;
  hasAgyBin: boolean;
  hasConfigJson: boolean;
}

function readPackageVersion(): string {
  const pkgPath = join(process.cwd(), "package.json");
  const raw = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
  if (typeof raw.version !== "string" || !raw.version.trim()) {
    throw new Error(`Campo "version" ausente ou inválido em ${pkgPath}`);
  }
  return raw.version.trim();
}

function isWsl(): boolean {
  return process.platform === "linux" && Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
}

function resolveWindowsHomeFromWsl(): string | null {
  try {
    const cmd = Bun.spawnSync(["cmd.exe", "/c", "echo %USERPROFILE%"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const winHome = new TextDecoder().decode(cmd.stdout).trim();
    if (!winHome || winHome.includes("%USERPROFILE%")) return null;

    const wsl = Bun.spawnSync(["wslpath", winHome], { stdout: "pipe", stderr: "ignore" });
    const linuxPath = new TextDecoder().decode(wsl.stdout).trim();
    return linuxPath || null;
  } catch {
    return null;
  }
}

function countConversationDbs(geminiRoot: string): number {
  const dir = join(geminiRoot, "antigravity", "conversations");
  if (!existsSync(dir)) return 0;
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".db")).length;
  } catch {
    return 0;
  }
}

function probeCandidate(source: InstallCandidate["source"], geminiRoot: string): InstallCandidate {
  const configDir = join(geminiRoot, "config");
  const hasAgyBin =
    existsSync(join(geminiRoot, "bin", "agy.exe")) || existsSync(join(geminiRoot, "bin", "agy"));
  return {
    source,
    geminiRoot,
    configDir,
    sessionDbCount: countConversationDbs(geminiRoot),
    hasAgyBin,
    hasConfigJson: existsSync(join(configDir, "config.json")),
  };
}

function discoverInstallCandidates(explicitTarget?: string): InstallCandidate[] {
  const raw: Array<{ source: InstallCandidate["source"]; geminiRoot: string }> = [];

  if (explicitTarget && explicitTarget !== "all") {
    const abs = resolve(explicitTarget);
    const geminiRoot = abs.endsWith(".gemini") ? abs : join(abs, ".gemini");
    raw.push({ source: "flag", geminiRoot });
  } else {
    if (process.platform === "darwin") {
      raw.push({ source: "macos", geminiRoot: join(homedir(), ".gemini") });
    } else if (process.platform === "win32") {
      raw.push({ source: "windows", geminiRoot: join(homedir(), ".gemini") });
    } else if (isWsl()) {
      const winHome = resolveWindowsHomeFromWsl();
      if (winHome) {
        raw.push({ source: "windows-via-wsl", geminiRoot: join(winHome, ".gemini") });
      }
      raw.push({ source: "wsl-linux", geminiRoot: join(homedir(), ".gemini") });
    } else {
      raw.push({ source: "linux", geminiRoot: join(homedir(), ".gemini") });
    }
  }

  const seen = new Set<string>();
  const found: InstallCandidate[] = [];
  for (const item of raw) {
    if (seen.has(item.geminiRoot)) continue;
    seen.add(item.geminiRoot);
    if (item.source === "flag" || existsSync(item.geminiRoot)) {
      found.push(probeCandidate(item.source, item.geminiRoot));
    }
  }

  return found.sort((a, b) => b.sessionDbCount - a.sessionDbCount);
}

function parseTargetFlag(argv: string[]): string | undefined {
  if (argv.includes("--all")) return "all";
  const idx = argv.indexOf("--target");
  if (idx !== -1 && argv[idx + 1]) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith("--target="));
  return eq ? eq.slice("--target=".length) : undefined;
}

async function chooseTargets(
  candidates: InstallCandidate[],
  targetFlag?: string,
): Promise<InstallCandidate[]> {
  if (candidates.length === 0) {
    console.error("Nenhuma pasta .gemini encontrada neste ambiente.");
    console.error("Informe o caminho manualmente com: bun run install:plugin -- --target <caminho>");
    process.exit(1);
  }

  if (targetFlag === "all") {
    console.log(
      `\nModo --all (não-interativo): instalando em ${candidates.length} ambiente(s) detectado(s):`,
    );
    for (const c of candidates) {
      console.log(`  - [${c.source}] ${c.geminiRoot} (${c.sessionDbCount} sessões .db)`);
    }
    return candidates;
  }
  if (candidates.length === 1) return candidates;

  if (!stdin.isTTY) {
    const best = candidates[0]!;
    console.log(
      `Múltiplos ambientes encontrados (modo não-interativo). Selecionando o mais populado: ${best.geminiRoot}`,
    );
    return [best];
  }

  console.log("\nForam encontradas múltiplas instalações do Antigravity:\n");
  console.log("  # | Ambiente        | Sessões (.db) | agy bin | Caminho");
  console.log("  --+-----------------+---------------+---------+-----------------------------------------");
  candidates.forEach((c, i) => {
    const bin = c.hasAgyBin ? "sim" : "não";
    console.log(
      `  ${i + 1} | ${c.source.padEnd(15)} | ${String(c.sessionDbCount).padStart(13)} | ${bin.padEnd(7)} | ${c.geminiRoot}`,
    );
  });

  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const answer = (
      await rl.question(`\nEm qual instalação deseja instalar? [1-${candidates.length}, all, q] (padrão: 1): `)
    )
      .trim()
      .toLowerCase();

    if (answer === "q" || answer === "n") {
      console.log("Instalação cancelada.");
      process.exit(0);
    }
    if (answer === "all" || answer === "a") return candidates;

    const chosenIndex = answer === "" ? 1 : Number(answer);
    if (!Number.isInteger(chosenIndex) || chosenIndex < 1 || chosenIndex > candidates.length) {
      console.error(`Opção inválida: "${answer}".`);
      process.exit(1);
    }
    return [candidates[chosenIndex - 1]!];
  } finally {
    rl.close();
  }
}

function buildBundle(): { distPluginDir: string; distSidecarDir: string; distAssetsDir: string } {
  const distPluginDir = join(process.cwd(), "dist", "plugin");
  const distSidecarDir = join(distPluginDir, "sidecars", SIDECAR_NAME);
  const distAssetsDir = join(distPluginDir, "assets");
  mkdirSync(distSidecarDir, { recursive: true });
  mkdirSync(distAssetsDir, { recursive: true });

  return { distPluginDir, distSidecarDir, distAssetsDir };
}

async function run(): Promise<void> {
  const version = readPackageVersion();
  const { distPluginDir, distSidecarDir, distAssetsDir } = buildBundle();

  const buildResult = await Bun.build({
    entrypoints: [join(process.cwd(), "src", "sidecar", "main.ts")],
    outdir: distSidecarDir,
    naming: "main.mjs",
    target: "node",
    format: "esm",
    external: ["sidecar_sdk", "node:sqlite"],
    minify: false,
    define: {
      __SIDECAR_VERSION__: JSON.stringify(version),
    },
  });

  if (!buildResult.success) {
    console.error("Falha ao empacotar o sidecar:");
    for (const log of buildResult.logs) console.error(log);
    process.exit(1);
  }

  copyFileSync(
    join(process.cwd(), "src", "sidecar", "index.html"),
    join(distSidecarDir, "index.html"),
  );
  copyFileSync(
    join(process.cwd(), "src", "sidecar", "breakdown-ui.js"),
    join(distSidecarDir, "breakdown-ui.js"),
  );
  copyFileSync(
    join(process.cwd(), "src", "sidecar", "hygiene-ui.js"),
    join(distSidecarDir, "hygiene-ui.js"),
  );
  copyFileSync(
    join(process.cwd(), "src", "sidecar", "subagents-ui.js"),
    join(distSidecarDir, "subagents-ui.js"),
  );
  copyFileSync(
    join(process.cwd(), "src", "sidecar", "refresh-controller.js"),
    join(distSidecarDir, "refresh-controller.js"),
  );
  copyFileSync(
    join(process.cwd(), "src", "sidecar", "client.js"),
    join(distSidecarDir, "client.js"),
  );
  copyFileSync(
    join(process.cwd(), "src", "sidecar", "logo.svg"),
    join(distAssetsDir, "logo.svg"),
  );

  const pluginJson = {
    name: PLUGIN_NAME,
    displayName: "Antigravity Context Inspector",
    version,
    logo: "assets/logo.svg",
    description: "Live context window, prompt cache TTL, model switches and AUC monitor.",
    author: { name: "Bruno Benchimol" },
    license: "MIT",
    keywords: ["antigravity", "context", "cache", "observability"],
  };

  const sidecarJson = {
    command: "node",
    args: ["main.mjs"],
    restart_policy: "on-failure",
    display_name: "Context Inspector",
    description: "Live context window, prompt cache TTL, model switches and AUC monitor.",
    has_web_ui: true,
    ui_config: {
      views: [
        {
          path: "/",
          entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE",
          title: "Context Inspector",
        },
      ],
    },
  };

  writeFileSync(join(distPluginDir, "plugin.json"), `${JSON.stringify(pluginJson, null, 2)}\n`);
  writeFileSync(join(distSidecarDir, "sidecar.json"), `${JSON.stringify(sidecarJson, null, 2)}\n`);

  console.log(`Build v${version} concluído em: ${distPluginDir}`);

  if (!process.argv.includes("--install")) {
    console.log("Use --install para instalar interativamente em ~/.gemini/config/plugins/.");
    return;
  }

  const targetFlag = parseTargetFlag(process.argv.slice(2));
  const candidates = discoverInstallCandidates(targetFlag);
  const selected = await chooseTargets(candidates, targetFlag);

  const optInSnippet = JSON.stringify(
    {
      sidecars: {
        [`${PLUGIN_NAME}/${SIDECAR_NAME}`]: {
          enabled: true,
        },
      },
    },
    null,
    2,
  );

  for (const target of selected) {
    const targetPluginDir = join(target.configDir, "plugins", PLUGIN_NAME);
    const targetSidecarDir = join(targetPluginDir, "sidecars", SIDECAR_NAME);
    const targetAssetsDir = join(targetPluginDir, "assets");

    mkdirSync(targetSidecarDir, { recursive: true });
    mkdirSync(targetAssetsDir, { recursive: true });

    copyFileSync(join(distPluginDir, "plugin.json"), join(targetPluginDir, "plugin.json"));
    copyFileSync(join(distSidecarDir, "sidecar.json"), join(targetSidecarDir, "sidecar.json"));
    copyFileSync(join(distSidecarDir, "main.mjs"), join(targetSidecarDir, "main.mjs"));
    copyFileSync(join(distSidecarDir, "index.html"), join(targetSidecarDir, "index.html"));
    copyFileSync(join(distSidecarDir, "breakdown-ui.js"), join(targetSidecarDir, "breakdown-ui.js"));
    copyFileSync(join(distSidecarDir, "hygiene-ui.js"), join(targetSidecarDir, "hygiene-ui.js"));
    copyFileSync(join(distSidecarDir, "subagents-ui.js"), join(targetSidecarDir, "subagents-ui.js"));
    copyFileSync(
      join(distSidecarDir, "refresh-controller.js"),
      join(targetSidecarDir, "refresh-controller.js"),
    );
    copyFileSync(join(distSidecarDir, "client.js"), join(targetSidecarDir, "client.js"));
    copyFileSync(join(distAssetsDir, "logo.svg"), join(targetAssetsDir, "logo.svg"));

    console.log(`\nPlugin v${version} instalado em [${target.source}]: ${targetPluginDir}`);
    console.log(`Ative manualmente em: ${join(target.configDir, "config.json")}`);
  }

  console.log(`\nBloco de opt-in para config.json:\n${optInSnippet}`);
}

await run();
