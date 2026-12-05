import { statSync } from "node:fs";

export interface DbFileSignature {
  signature: string;
  fileMtimeMs: number;
}

/**
 * Computes a lightweight change signature from `.db` and `-wal` mtimeMs + size
 * without copying snapshots or opening SQLite.
 */
export function statDbSignature(dbPath: string): DbFileSignature | null {
  try {
    const dbStat = statSync(dbPath);
    let walMtimeMs = 0;
    let walSize = 0;
    try {
      const walStat = statSync(`${dbPath}-wal`);
      walMtimeMs = walStat.mtimeMs;
      walSize = walStat.size;
    } catch {
      // -wal may not exist when there are no pending WAL frames
    }
    return {
      signature: `${dbStat.mtimeMs}:${dbStat.size}|${walMtimeMs}:${walSize}`,
      fileMtimeMs: Math.max(dbStat.mtimeMs, walMtimeMs),
    };
  } catch {
    return null;
  }
}
