import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AntigravityPaths {
  rootDir: string;
  summariesDb: string;
  conversationsDir: string;
}

export interface CandidateProbe {
  source: "flag" | "env" | "wsl-home" | "windows-home";
  rootDir: string;
  hasSummariesDb: boolean;
  conversationDbCount: number;
}

function resolveWindowsHomeFromWsl(): string | null {
  try {
    const cmd = Bun.spawnSync(["cmd.exe", "/c", "echo %USERPROFILE%"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const winHome = new TextDecoder().decode(cmd.stdout).trim();
    if (!winHome || winHome.includes("%USERPROFILE%")) return null;

    const wsl = Bun.spawnSync(["wslpath", winHome], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const linuxPath = new TextDecoder().decode(wsl.stdout).trim();
    return linuxPath || null;
  } catch {
    return null;
  }
}

function countConversationDbs(conversationsDir: string): number {
  if (!existsSync(conversationsDir)) return 0;
  try {
    return readdirSync(conversationsDir).filter((f) => f.endsWith(".db")).length;
  } catch {
    return 0;
  }
}

export function probeAntigravityCandidates(explicitRoot?: string): CandidateProbe[] {
  const raw: Array<{ source: CandidateProbe["source"]; rootDir: string }> = [];
  if (explicitRoot) raw.push({ source: "flag", rootDir: explicitRoot });
  if (process.env.AG_DATA_DIR) raw.push({ source: "env", rootDir: process.env.AG_DATA_DIR });

  raw.push({ source: "wsl-home", rootDir: join(homedir(), ".gemini", "antigravity") });

  const wslWinHome = resolveWindowsHomeFromWsl();
  if (wslWinHome) {
    raw.push({ source: "windows-home", rootDir: join(wslWinHome, ".gemini", "antigravity") });
  }

  const seen = new Set<string>();
  const probes: CandidateProbe[] = [];

  for (const item of raw) {
    if (seen.has(item.rootDir)) continue;
    seen.add(item.rootDir);

    const summariesDb = join(item.rootDir, "conversation_summaries.db");
    const conversationsDir = join(item.rootDir, "conversations");
    probes.push({
      source: item.source,
      rootDir: item.rootDir,
      hasSummariesDb: existsSync(summariesDb),
      conversationDbCount: countConversationDbs(conversationsDir),
    });
  }

  return probes;
}

export function discoverAntigravityPaths(explicitRoot?: string): AntigravityPaths {
  const probes = probeAntigravityCandidates(explicitRoot);
  const valid = probes.filter((p) => p.hasSummariesDb);

  if (valid.length === 0) {
    const tried = probes.map((p) => `${p.source}:${p.rootDir}`).join(", ");
    throw new Error(
      `Diretório do Antigravity não encontrado. Tentados: ${tried}. Use --data-dir ou AG_DATA_DIR.`,
    );
  }

  // Se o usuário informou explicitamente --data-dir ou AG_DATA_DIR, respeita;
  // caso contrário, seleciona o diretório com mais sessões (.db).
  const explicit = valid.find((p) => p.source === "flag" || p.source === "env");
  const chosen =
    explicit ?? [...valid].sort((a, b) => b.conversationDbCount - a.conversationDbCount)[0]!;

  return {
    rootDir: chosen.rootDir,
    summariesDb: join(chosen.rootDir, "conversation_summaries.db"),
    conversationsDir: join(chosen.rootDir, "conversations"),
  };
}