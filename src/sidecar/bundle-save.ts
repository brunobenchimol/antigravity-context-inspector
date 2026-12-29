import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import type { RenderedBundleFile } from "../core/bundle-markdown.ts";

export type DefaultDirSource = "downloads" | "home" | "temp";
export type BundleSaveMode = "md" | "zip" | "json" | "dir";

export interface ResolvedDefaultDir {
  dir: string;
  source: DefaultDirSource;
}

export interface TargetDirOptions {
  homeDir?: string;
  tempDir?: string;
}

export type ValidateTargetDirResult =
  | {
      ok: true;
      dir: string;
      source: DefaultDirSource | "custom";
    }
  | {
      ok: false;
      status: 400 | 403;
      error: string;
    };

export interface SaveBundleParams {
  targetDir: string;
  defaultSource?: DefaultDirSource;
  baseName: string;
  mode: BundleSaveMode;
  filename: string;
  bytes: Uint8Array;
  files?: readonly RenderedBundleFile[];
  protectedDirs: readonly string[];
}

export interface SavedBundleResult {
  savedPath: string;
  filename: string;
  bytes: number;
  fileCount: number;
  targetDir: string;
  defaultSource?: DefaultDirSource;
}

function normalizeForCompare(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isPathInside(candidatePath: string, protectedRoot: string): boolean {
  const candNorm = normalizeForCompare(candidatePath);
  const rootNorm = normalizeForCompare(protectedRoot);
  const rel = relative(rootNorm, candNorm);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function safeRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function isProtectedPath(candidatePath: string, protectedDirs: readonly string[]): boolean {
  const candReal = safeRealpath(candidatePath);
  for (const rawRoot of protectedDirs) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    if (isPathInside(candidatePath, trimmed)) return true;
    const rootReal = safeRealpath(trimmed);
    if (rootReal && isPathInside(candidatePath, rootReal)) return true;
    if (candReal && isPathInside(candReal, trimmed)) return true;
    if (candReal && rootReal && isPathInside(candReal, rootReal)) return true;
  }
  return false;
}

function isWritableDirectory(dirPath: string): boolean {
  try {
    if (!existsSync(dirPath)) return false;
    if (!statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function expandLeadingTilde(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

function sanitizeSafeFileName(rawName: string): string {
  const clean = basename(rawName.replace(/\\/g, "/")).trim();
  if (!clean || clean === "." || clean === "..") {
    throw new Error(`Invalid bundle entry filename: "${rawName}"`);
  }
  return clean;
}

/**
 * Resolves the default writable export directory outside protected Antigravity paths
 * in deterministic multi-OS order: Downloads -> Home -> Temp.
 */
export function resolveDefaultExportDir(
  protectedDirs: readonly string[],
  options?: TargetDirOptions,
): ResolvedDefaultDir {
  const home = options?.homeDir?.trim() || homedir();
  const temp = options?.tempDir?.trim() || tmpdir();

  const candidates: Array<{ dir: string; source: DefaultDirSource }> = [
    { dir: join(home, "Downloads"), source: "downloads" },
    { dir: home, source: "home" },
    { dir: temp, source: "temp" },
  ];

  for (const candidate of candidates) {
    const abs = resolve(candidate.dir);
    if (!isWritableDirectory(abs)) continue;
    if (isProtectedPath(abs, protectedDirs)) continue;
    return { dir: abs, source: candidate.source };
  }

  throw new Error(
    "No writable export directory found outside Antigravity data directory (checked Downloads, Home, and Temp).",
  );
}

/**
 * Validates an explicit or default export directory, strictly blocking any location
 * inside `protectedDirs` (e.g., Antigravity `dataDir`, `conversations/`, `brain/`).
 */
export function validateTargetDir(
  requestedDir: string | undefined,
  protectedDirs: readonly string[],
  options?: TargetDirOptions,
): ValidateTargetDirResult {
  const trimmed = typeof requestedDir === "string" ? requestedDir.trim() : "";
  if (!trimmed) {
    try {
      const def = resolveDefaultExportDir(protectedDirs, options);
      return { ok: true, dir: def.dir, source: def.source };
    } catch (err) {
      return {
        ok: false,
        status: 400,
        error: err instanceof Error ? err.message : "Could not resolve default export directory",
      };
    }
  }

  const home = options?.homeDir?.trim() || homedir();
  const expanded = expandLeadingTilde(trimmed, home);
  const absDir = resolve(expanded);

  if (isProtectedPath(absDir, protectedDirs)) {
    return {
      ok: false,
      status: 403,
      error: `Refusing to write inside protected Antigravity data directory: ${absDir}`,
    };
  }

  if (!existsSync(absDir)) {
    return {
      ok: false,
      status: 400,
      error: `Destination folder does not exist: ${absDir}`,
    };
  }

  try {
    if (!statSync(absDir).isDirectory()) {
      return {
        ok: false,
        status: 400,
        error: `Destination path is not a folder: ${absDir}`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: `Cannot inspect destination folder: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isWritableDirectory(absDir)) {
    return {
      ok: false,
      status: 400,
      error: `Destination folder is not writable: ${absDir}`,
    };
  }

  return { ok: true, dir: absDir, source: "custom" };
}

/**
 * Safely writes a forensic bundle artifact (`md`, `zip`, `json`, or unpacked `dir`)
 * strictly inside the validated `targetDir` and outside all `protectedDirs`.
 */
export function saveBundleToDisk(params: SaveBundleParams): SavedBundleResult {
  const { targetDir, defaultSource, mode, protectedDirs } = params;
  const safeBase = sanitizeSafeFileName(params.baseName);

  if (isProtectedPath(targetDir, protectedDirs)) {
    throw new Error(`Refusing to write inside protected Antigravity data directory: ${targetDir}`);
  }

  if (mode === "dir") {
    const outDir = resolve(targetDir, safeBase);
    if (!isPathInside(outDir, targetDir) || isProtectedPath(outDir, protectedDirs)) {
      throw new Error(`Unsafe destination directory: ${outDir}`);
    }
    const entries = params.files ?? [];
    mkdirSync(outDir, { recursive: true });
    let totalBytes = 0;
    for (const file of entries) {
      const safeName = sanitizeSafeFileName(file.name);
      const destFile = resolve(outDir, safeName);
      if (!isPathInside(destFile, outDir) || isProtectedPath(destFile, protectedDirs)) {
        throw new Error(`Unsafe destination file path: ${destFile}`);
      }
      writeFileSync(destFile, file.content, "utf8");
      totalBytes += file.bytes;
    }
    return {
      savedPath: outDir,
      filename: safeBase,
      bytes: totalBytes,
      fileCount: entries.length,
      targetDir,
      ...(defaultSource ? { defaultSource } : {}),
    };
  }

  const safeFilename = sanitizeSafeFileName(params.filename);
  const destFile = resolve(targetDir, safeFilename);
  if (!isPathInside(destFile, targetDir) || isProtectedPath(destFile, protectedDirs)) {
    throw new Error(`Unsafe destination file path: ${destFile}`);
  }

  writeFileSync(destFile, params.bytes);
  return {
    savedPath: destFile,
    filename: safeFilename,
    bytes: params.bytes.byteLength,
    fileCount: 1,
    targetDir,
    ...(defaultSource ? { defaultSource } : {}),
  };
}
