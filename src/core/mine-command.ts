function stripOuterQuotes(raw: string): string {
  const s = raw.trim();
  if (s.length < 2) return s;
  const first = s[0];
  const last = s[s.length - 1];
  if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
    const inner = s.slice(1, -1);
    return first === '"' ? inner.replace(/\\"/g, '"') : inner;
  }
  return s;
}

function unwrapWslCommand(cmd: string): string | null {
  const m = /^wsl(?:\.exe)?\s+([\s\S]*)$/i.exec(cmd);
  if (!m) return null;
  let rest = m[1]!.trim();
  if (!rest) return null;

  // Preserve informational `wsl -l` / `wsl --list` / `wsl --status`
  if (/^(?:-l|--list|--status|--version|--help)\b/i.test(rest)) return null;

  // Strip wsl flags like `-d <distro>`, `-u <user>`, `--cd <dir>`, `--`
  while (rest.length > 0) {
    const optVal = /^(?:-d|--distribution|-u|--user|--cd)\s+(?:"[^"]*"|'[^']*'|\S+)\s+([\s\S]*)$/i.exec(rest);
    if (optVal) {
      rest = optVal[1]!.trim();
      continue;
    }
    const bareOpt = /^(?:--exec|-e|--)\s+([\s\S]*)$/i.exec(rest);
    if (bareOpt) {
      rest = bareOpt[1]!.trim();
      continue;
    }
    break;
  }
  return rest || null;
}

function unwrapPowerShellCommand(cmd: string): string | null {
  const m = /^(?:powershell|pwsh)(?:\.exe)?\s+([\s\S]*)$/i.exec(cmd);
  if (!m) return null;
  let rest = m[1]!.trim();

  while (rest.length > 0) {
    const cmdFlag = /^(?:-Command|-c)\s+([\s\S]+)$/i.exec(rest);
    if (cmdFlag) {
      return stripOuterQuotes(cmdFlag[1]!);
    }
    const skipVal = /^-(?:ExecutionPolicy|ep|WindowStyle|w|InputFormat|OutputFormat)\s+\S+\s+([\s\S]*)$/i.exec(rest);
    if (skipVal) {
      rest = skipVal[1]!.trim();
      continue;
    }
    const skipFlag = /^-(?:NoProfile|nop|NonInteractive|noni|NoLogo|nol|Sta|Mta)\s+([\s\S]*)$/i.exec(rest);
    if (skipFlag) {
      rest = skipFlag[1]!.trim();
      continue;
    }
    break;
  }
  return null;
}

function unwrapShellWrappers(rawCmd: string): string {
  let cmd = rawCmd.trim();
  for (let i = 0; i < 4; i++) {
    const wslInner = unwrapWslCommand(cmd);
    if (wslInner !== null) {
      cmd = wslInner;
      continue;
    }
    const bashMatch = /^(?:bash|sh|zsh)(?:\.exe)?\s+-(?:l?c|c)\s+([\s\S]+)$/i.exec(cmd);
    if (bashMatch) {
      cmd = stripOuterQuotes(bashMatch[1]!);
      continue;
    }
    const psInner = unwrapPowerShellCommand(cmd);
    if (psInner !== null) {
      cmd = psInner;
      continue;
    }
    const cmdMatch = /^cmd(?:\.exe)?\s+\/[ck]\s+([\s\S]+)$/i.exec(cmd);
    if (cmdMatch) {
      cmd = stripOuterQuotes(cmdMatch[1]!);
      continue;
    }
    break;
  }

  // Strip trivial POSIX env/pwd preamble inside `bash -lc`
  while (/^(?:export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)|pwd)\s*(?:;|&&)\s*/i.test(cmd)) {
    cmd = cmd.replace(/^(?:export\s+[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)|pwd)\s*(?:;|&&)\s*/i, "");
  }
  return cmd.trim();
}

const JS_TS_SYNTAX_RE =
  /\bconsole\.(?:log|error|warn|info|debug)\s*\(|\bimport\s+(?:[\w*{}\s,]+\s+from\s+)?['"][^'"]+['"]|\bawait\s+[A-Za-z_$]|(?:^|\n)\s*(?:const|let|var|async\s+function|function)\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(?:=|\()|\bfor\s*\(\s*(?:let|const|var)\s+|\.[A-Za-z_$][A-Za-z0-9_$]*\([^)]*\)\s*;|\bBun\.(?:file|write|sleep|spawn)\b/m;
const JS_FRAGMENT_RE =
  /^\s*(?:console\.(?:log|error|warn|info|debug)\s*\(|[A-Za-z_$][A-Za-z0-9_$.]*\.[A-Za-z_$][A-Za-z0-9_$]*\s*\(|(?:const|let|var|async\s+function|function)\s+[A-Za-z_$][A-Za-z0-9_$]*\s*(?:=|\()|import\s+(?:[\w*{}\s,]+\s+from\s+)?['"]|for\s*\(\s*(?:let|const|var)\s+|[A-Za-z_$][A-Za-z0-9_$]*\)\s*;?\s*$)/;
const PY_SYNTAX_RE =
  /(?:^|\n)\s*(?:import\s+\w+|from\s+\w+\s+import\b|def\s+\w+\s*\(|print\s*\(|for\s+\w+\s+in\s+)/m;
const PS_HERESTRING_RE = /@'[\s\S]*?'@|@"[\s\S]*?"@/;
const PS_CMDLET_OR_VAR_RE =
  /\$[A-Za-z_][A-Za-z0-9_]*\s*=|(?<![-\w])Get-ChildItem\b|(?<![-\w])Select-String\b|\bforeach\s*\(\s*\$|(?<![-\w])(?:Get|Set|New|Remove|Select|Where|ForEach|Sort|Group|Measure|ConvertFrom|ConvertTo|Out|Write|Invoke)-[A-Za-z]+\b/i;

function classifyPowerShellInline(cmd: string): "ps:inventory" | "ps:inline_script" {
  const getChildCount = (cmd.match(/(?<![-\w])Get-ChildItem\b/gi) ?? []).length;
  const assignCount = (cmd.match(/\$[A-Za-z_][A-Za-z0-9_]*\s*=/g) ?? []).length;
  const selectStrCount = (cmd.match(/(?<![-\w])Select-String\b/gi) ?? []).length;
  const foreachCount = (cmd.match(/\bforeach\s*\(\s*\$/gi) ?? []).length;
  const hereCount = (cmd.match(/@'[\s\S]*?'@|@"[\s\S]*?"@/g) ?? []).length;
  const otherCmdlets = (
    cmd.match(
      /(?<![-\w])(?:Get-(?!ChildItem\b)|Set-|New-|Remove-|Select-(?!String\b)|Where-|ForEach-|Sort-|Group-|Measure-|ConvertFrom-|ConvertTo-|Out-|Write-|Invoke-)[A-Za-z]+\b/gi,
    ) ?? []
  ).length;
  const otherPsCount = assignCount + selectStrCount + foreachCount + hereCount + otherCmdlets;
  return getChildCount > 0 && getChildCount >= otherPsCount ? "ps:inventory" : "ps:inline_script";
}

const CMD_HEAD_PREFIX = "(?:^|[;&|\\n=(]\\s*(?:&\\s*)?)[\"']?(?:[^\\s;|&\"']*[/\\\\])?";
const BUN_EVAL_RE = new RegExp(`${CMD_HEAD_PREFIX}bun(?:\\.exe)?["']?(?:\\s+--?[A-Za-z0-9-]+)*\\s+(?:-e|--eval)\\b`, "i");
const NODE_EVAL_RE = new RegExp(`${CMD_HEAD_PREFIX}node(?:\\.exe)?["']?(?:\\s+--?[A-Za-z0-9-]+)*\\s+(?:-e|--eval|-p|--print)\\b`, "i");
const PY_EVAL_RE = new RegExp(`${CMD_HEAD_PREFIX}python(?:3|2)?(?:\\.exe)?["']?(?:\\s+--?[A-Za-z0-9-]+)*\\s+-c\\b`, "i");

/**
 * Detects inline scripts, eval flags, heredocs, here-strings and multi-line code blocks
 * BEFORE any slash normalization or splitting on `;` / `|` / `\n`.
 */
function detectInlineScriptBucket(cmd: string): string | null {
  // 1. Explicit eval invocations (`bun -e`, `node -e`, `python -c`) anywhere as a command head
  if (BUN_EVAL_RE.test(cmd)) return "bun:inline_script";
  if (NODE_EVAL_RE.test(cmd)) return "node:inline_script";
  if (PY_EVAL_RE.test(cmd)) return "py:inline_script";

  // 2. Pipes into runtime stdin (`... | bun -` / `| node -` / `| python -`)
  if (/\|\s*(?:&\s*)?["']?(?:[^\s;|&"']*[/\\])?bun(?:\.exe)?["']?(?:\s+run)?\s+-\s*(?:$|[;&|\n)])/i.test(cmd)) {
    return "bun:inline_script";
  }
  if (/\|\s*(?:&\s*)?["']?(?:[^\s;|&"']*[/\\])?node(?:\.exe)?["']?\s+-\s*(?:$|[;&|\n)])/i.test(cmd)) {
    return "node:inline_script";
  }
  if (/\|\s*(?:&\s*)?["']?(?:[^\s;|&"']*[/\\])?python(?:3|2)?(?:\.exe)?["']?\s+-\s*(?:$|[;&|\n)])/i.test(cmd)) {
    return "py:inline_script";
  }

  // 3. POSIX heredocs (`<<EOF`, `<<'EOF'`, etc.)
  if (/<<-?\s*['"]?[A-Za-z_][A-Za-z0-9_]*['"]?/.test(cmd)) {
    if (/(?:^|[;&|\n]\s*)(?:[^\s;|&"']*[/\\])?bun(?:\.exe)?\b/i.test(cmd)) return "bun:inline_script";
    if (/(?:^|[;&|\n]\s*)(?:[^\s;|&"']*[/\\])?node(?:\.exe)?\b/i.test(cmd)) return "node:inline_script";
    if (/(?:^|[;&|\n]\s*)(?:[^\s;|&"']*[/\\])?python(?:3|2)?(?:\.exe)?\b/i.test(cmd)) return "py:inline_script";
    if (/(?:^|[;&|\n]\s*)(?:[^\s;|&"']*[/\\])?(?:powershell|pwsh)(?:\.exe)?\b/i.test(cmd)) {
      return classifyPowerShellInline(cmd);
    }
    if (JS_TS_SYNTAX_RE.test(cmd)) return "bun:inline_script";
    if (PY_SYNTAX_RE.test(cmd)) return "py:inline_script";
  }

  // 4. PowerShell here-strings: check explicit interpreter invocation BEFORE ps:inline_script fallback
  if (PS_HERESTRING_RE.test(cmd)) {
    if (/\bbun(?:\.exe)?["']?(?:\s+--?[A-Za-z0-9-]+)*\s+(?:-e|--eval)\b/i.test(cmd)) return "bun:inline_script";
    if (/\bnode(?:\.exe)?["']?(?:\s+--?[A-Za-z0-9-]+)*\s+(?:-e|--eval|-p|--print)\b/i.test(cmd)) return "node:inline_script";
    if (/\bpython(?:3|2)?(?:\.exe)?["']?(?:\s+--?[A-Za-z0-9-]+)*\s+-c\b/i.test(cmd)) return "py:inline_script";
    return classifyPowerShellInline(cmd);
  }

  // 5. PowerShell cmdlets / variable assignments
  if (PS_CMDLET_OR_VAR_RE.test(cmd)) {
    return classifyPowerShellInline(cmd);
  }

  // 5. Multi-line blocks (>= 2 newlines) or leaked raw JS/TS statement fragments
  const newlineCount = (cmd.match(/\r?\n/g) ?? []).length;
  if (newlineCount >= 2) {
    if (/\bnode(?:\.exe)?\b/i.test(cmd) && JS_TS_SYNTAX_RE.test(cmd)) return "node:inline_script";
    if (/\bpython(?:3|2)?(?:\.exe)?\b/i.test(cmd) && PY_SYNTAX_RE.test(cmd)) return "py:inline_script";
    if (JS_TS_SYNTAX_RE.test(cmd)) return "bun:inline_script";
    if (PY_SYNTAX_RE.test(cmd)) return "py:inline_script";
  }

  if (JS_FRAGMENT_RE.test(cmd)) {
    return "bun:inline_script";
  }

  return null;
}

function extractFirstSegment(cmd: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === quote && cmd[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ";" || ch === "|" || ch === "\n") return cmd.slice(0, i).trim();
    if (ch === "&" && cmd[i + 1] === "&") return cmd.slice(0, i).trim();
  }
  return cmd.trim();
}

function tokenizeCommand(seg: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote) {
      if (ch === quote && seg[i - 1] !== "\\") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur.length > 0) { tokens.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function reduceBinaryName(token: string): string {
  const norm = token.replace(/\\/g, "/");
  const base = norm.includes("/") ? (norm.split("/").pop() ?? token) : token;
  return base.replace(/\.exe$/i, "");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeRootForRegex(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^file:\/\/\//i, "").replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (/^[A-Z]:\//.test(trimmed)) return trimmed[0]!.toLowerCase() + trimmed.slice(1);
  return trimmed;
}

function anonymizeText(input: string, workspaceRoots: string[]): string {
  let out = input;

  for (const root of workspaceRoots) {
    if (!root) continue;
    const normRoot = normalizeRootForRegex(root).replace(/\/+$/, "");
    if (!normRoot) continue;
    const slashRe = new RegExp(escapeRegExp(normRoot), "gi");
    const backSlashRe = new RegExp(escapeRegExp(normRoot.replace(/\//g, "\\")), "gi");
    out = out.replace(slashRe, "<WS_PATH>").replace(backSlashRe, "<WS_PATH>");

    const winDrive = /^([a-z]):\/(.*)$/i.exec(normRoot);
    if (winDrive) {
      const mntForm = `/mnt/${winDrive[1]!.toLowerCase()}/${winDrive[2]}`;
      out = out.replace(new RegExp(escapeRegExp(mntForm), "gi"), "<WS_PATH>");
    }
  }

  out = out.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    "<ID>",
  );
  out = out.replace(/(?<![A-Za-z0-9_-])[0-9a-f]{7,}(?![A-Za-z0-9_-])/gi, "<ID>");
  out = out.replace(/\bv?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/g, "<VER>");
  return out;
}

const BUN_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);
const GIT_SUBCMDS = new Set([
  "status", "diff", "log", "commit", "add", "tag", "push", "checkout", "branch", "switch", "stash",
]);
const DOTNET_SUBCMDS = new Set(["test", "build", "publish", "run"]);
const DOTNET_RUN_VALUE_FLAGS = new Set([
  "--project", "-p", "--framework", "-f", "--configuration", "-c", "--runtime", "-r",
  "--launch-profile", "--property", "--verbosity", "-v", "--arch", "-a", "--os", "--artifacts-path",
]);
const BUN_TEST_VALUE_FLAGS = new Set([
  "--timeout", "--bail", "--concurrency", "--max-concurrency", "--rerun-each",
  "--seed", "--reporter", "--reporter-outfile",
]);

function normalizeDotnetRun(args: string[]): string {
  const sepIdx = args.indexOf("--");
  if (sepIdx >= 0) {
    for (const tok of args.slice(sepIdx + 1)) {
      if (/^--[A-Za-z0-9][A-Za-z0-9_-]*$/.test(tok)) {
        return `dotnet run ${tok}`;
      }
    }
  }

  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "--") break;
    if (DOTNET_RUN_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok === "--no-build" || tok === "--no-restore" || tok === "--no-dependencies") {
      continue;
    }
    if (/^--[A-Za-z0-9][A-Za-z0-9_-]*$/.test(tok)) {
      return `dotnet run ${tok}`;
    }
  }
  return "dotnet run";
}

function isBunTestTargeted(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    if (tok === "-t" || tok === "--test-name-pattern" || tok === "--filter") return true;
    if (BUN_TEST_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (!tok.startsWith("-")) return true;
  }
  return false;
}

/**
 * Normalizes a `run_command` string into a canonical command bucket without leaking
 * multi-line JS/TS/PowerShell/Python inline fragments or repository-specific identifiers.
 */
export function normalizeCommandLine(rawCmd: string, workspaceRoots: string[] = []): string {
  const unwrapped = unwrapShellWrappers(rawCmd);
  if (!unwrapped) return "(empty)";

  // Detect multi-line blocks, here-strings and inline scripts BEFORE path/separator splits.
  const inlineBucket = detectInlineScriptBucket(unwrapped);
  if (inlineBucket !== null) return inlineBucket;

  const fullAnon = anonymizeText(unwrapped, workspaceRoots);
  const firstSeg = extractFirstSegment(fullAnon) || fullAnon;
  const rawTokens = tokenizeCommand(firstSeg);
  if (rawTokens.length === 0) return "(empty)";

  const bin = reduceBinaryName(rawTokens[0]!);
  const binLower = bin.toLowerCase();
  const rest = rawTokens.slice(1);

  if (BUN_RUNNERS.has(binLower) && rest[0] === "run" && rest[1]) {
    const script = rest[1].includes("/") || rest[1].includes("\\") || rest[1].includes("<WS_PATH>")
      ? "<script_path>"
      : rest[1];
    return `${binLower} run ${script}`;
  }

  if (binLower === "bun" && rest[0] === "test") {
    return isBunTestTargeted(rest.slice(1)) ? "bun test (targeted)" : "bun test (full)";
  }

  if (binLower === "bun" && (rest[0] === "-e" || rest[0] === "--eval")) {
    return "bun:inline_script";
  }
  if (binLower === "node" && (rest[0] === "-e" || rest[0] === "--eval" || rest[0] === "-p" || rest[0] === "--print")) {
    return "node:inline_script";
  }
  if ((binLower === "python" || binLower === "python3" || binLower === "python2") && rest[0] === "-c") {
    return "py:inline_script";
  }

  if (binLower === "dotnet" && rest[0] && DOTNET_SUBCMDS.has(rest[0])) {
    return rest[0] === "run" ? normalizeDotnetRun(rest.slice(1)) : `dotnet ${rest[0]}`;
  }

  if (binLower === "git") {
    let subIdx = 0;
    if (rest[0] === "-C" && rest[1]) subIdx = 2;
    const sub = rest[subIdx];
    if (sub && GIT_SUBCMDS.has(sub)) {
      return `git ${sub}`;
    }
  }

  const normalizedTokens = [bin, ...rest];
  const nonFlags = normalizedTokens.filter((t) => !t.startsWith("-"));
  if (nonFlags.length <= 1) {
    return nonFlags[0] ?? bin;
  }
  const second = nonFlags[1]!;
  const cleanSecond =
    second.includes("/") || second.includes("\\") || second.includes("<WS_PATH>") || second.startsWith("~")
      ? "<PATH>"
      : second;
  return `${nonFlags[0]} ${cleanSecond}`;
}
