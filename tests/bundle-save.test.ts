import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { BundleApiService, handleBundleApiRequest, type BundleApiDeps } from "../src/sidecar/bundle-api.ts";
import { resolveDefaultExportDir, validateTargetDir } from "../src/sidecar/bundle-save.ts";
import type { LiveConversationRaw, SummaryHint } from "../src/storage/node-sqlite.ts";

function encodeVarint(value: number): number[] {
  const out: number[] = [];
  let v = value;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v);
  return out;
}
const fieldVarint = (n: number, v: number): number[] => [...encodeVarint((n << 3) | 0), ...encodeVarint(v)];
const fieldBytes = (n: number, p: number[]): number[] => [...encodeVarint((n << 3) | 2), ...encodeVarint(p.length), ...p];
const fieldString = (n: number, s: string): number[] => fieldBytes(n, [...new TextEncoder().encode(s)]);

function makeGenBlob(fresh: number, cache: number, stepIdx: number): Uint8Array {
  const usage = [...fieldVarint(2, fresh), ...fieldVarint(3, 100), ...fieldVarint(5, cache), ...fieldVarint(9, 40), ...fieldVarint(10, 60)];
  const inner = [...fieldBytes(4, usage), ...fieldString(19, "MODEL_TEST"), ...fieldString(21, "Test Model")];
  return new Uint8Array([...fieldBytes(1, inner), ...fieldBytes(2, encodeVarint(stepIdx))]);
}

function makeLiveRaw(id: string, baseSec: number): LiveConversationRaw {
  const genRows = [
    { idx: 0, data: makeGenBlob(18_000, 0, 0) },
    { idx: 1, data: makeGenBlob(1_500, 18_000, 2) },
  ];
  const stepRows = genRows.map((_, i) => ({
    idx: i * 2,
    step_type: 15,
    status: 3,
    has_error: 0,
    step_payload: new Uint8Array(
      fieldBytes(5, [...fieldBytes(1, fieldVarint(1, baseSec + i * 30)), ...fieldBytes(8, fieldVarint(1, baseSec + i * 30 + 3))]),
    ),
  }));
  return {
    genRows,
    stepRows,
    lastGenBlob: genRows[genRows.length - 1]!.data,
    signature: `sig-${id}`,
    fileMtimeMs: (baseSec + 90) * 1000,
    stepWindowStats: { startedAtMs: baseSec * 1000, endedAtMs: (baseSec + 90) * 1000, stepErrorCount: 0 },
  };
}

function makeService(protectedDataDir: string): BundleApiService {
  const parentId = "save1111-aaaa-bbbb";
  const childId = "save2222-cccc-dddd";
  const baseSec = Math.floor(Date.UTC(2026, 6, 1, 9, 0, 0) / 1000);
  const hints = new Map<string, SummaryHint>([
    [parentId, { conversationId: parentId, title: "Save Test Root", workspaces: ["file:///workspace/demo"], stepCount: 4, lastModifiedTime: new Date((baseSec + 90) * 1000).toISOString() }],
    [childId, { conversationId: childId, title: "Worker", workspaces: ["file:///workspace/demo"], parentConversationId: parentId, agentName: "research", taskTitle: "Audit module phase 1", stepCount: 4, lastModifiedTime: new Date((baseSec + 120) * 1000).toISOString() }],
  ]);
  const raws = new Map<string, LiveConversationRaw>([
    [parentId, makeLiveRaw(parentId, baseSec)],
    [childId, makeLiveRaw(childId, baseSec + 45)],
  ]);
  const deps: BundleApiDeps = {
    statDbSignature: (p) => ([...raws.keys()].some((id) => p.endsWith(`${id}.db`)) ? { signature: "sig", fileMtimeMs: baseSec * 1000 } : null),
    listAllConversations: () => [...raws.keys()].map((id) => ({ conversationId: id, dbPath: `/virtual/${id}.db`, signature: `sig-${id}`, mtimeMs: baseSec * 1000 })),
    loadConversationLive: (_d, id) => raws.get(id) ?? null,
    loadSummaryHints: () => hints,
    loadChildSessionSummaries: (_s, pid) =>
      pid === parentId
        ? [{ conversationId: childId, title: "Worker", stepCount: 4, lastModifiedTime: new Date((baseSec + 120) * 1000).toISOString(), workspaceUris: ["file:///workspace/demo"], parentConversationId: parentId, agentName: "research", taskTitle: "Audit module phase 1" }]
        : [],
  };
  return new BundleApiService(join(protectedDataDir, "conversations"), join(protectedDataDir, "conversation_summaries.db"), undefined, deps, [protectedDataDir]);
}

function listZipEntries(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  expect(view.getUint32(0, true)).toBe(0x04034b50);
  const eocdOffset = zip.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const total = view.getUint16(eocdOffset + 10, true);
  let cd = view.getUint32(eocdOffset + 16, true);
  const out = new Map<string, string>();
  for (let i = 0; i < total; i++) {
    const method = view.getUint16(cd + 10, true);
    const nameLen = view.getUint16(cd + 28, true);
    const localOff = view.getUint32(cd + 42, true);
    const name = decoder.decode(zip.subarray(cd + 46, cd + 46 + nameLen));
    const lComp = view.getUint32(localOff + 18, true);
    const lName = view.getUint16(localOff + 26, true);
    const lExtra = view.getUint16(localOff + 28, true);
    const start = localOff + 30 + lName + lExtra;
    const raw = method === 0 ? zip.subarray(start, start + lComp) : new Uint8Array(inflateRawSync(zip.subarray(start, start + lComp)));
    out.set(name, decoder.decode(raw));
    cd += 46 + nameLen;
  }
  return out;
}

describe("bundle-save path resolution and security guards", () => {
  it("falls back deterministically Downloads -> Home -> Temp", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-save-fallback-"));
    try {
      const home = join(root, "home");
      const downloads = join(home, "Downloads");
      const temp = join(root, "temp");
      mkdirSync(downloads, { recursive: true });
      mkdirSync(temp, { recursive: true });

      const r1 = resolveDefaultExportDir([], { homeDir: home, tempDir: temp });
      expect(r1).toEqual({ dir: downloads, source: "downloads" });

      rmSync(downloads, { recursive: true, force: true });
      const r2 = resolveDefaultExportDir([], { homeDir: home, tempDir: temp });
      expect(r2).toEqual({ dir: home, source: "home" });

      // When home itself is protected, falls back to temp
      const r3 = resolveDefaultExportDir([home], { homeDir: home, tempDir: temp });
      expect(r3).toEqual({ dir: temp, source: "temp" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks writes inside protected Antigravity dataDir and rejects missing custom folders", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-save-guard-"));
    try {
      const dataDir = join(root, ".gemini", "antigravity");
      const convDir = join(dataDir, "conversations");
      const siblingDir = join(root, ".gemini", "antigravity-exports");
      mkdirSync(convDir, { recursive: true });
      mkdirSync(siblingDir, { recursive: true });

      const insideData = validateTargetDir(dataDir, [dataDir]);
      expect(insideData.ok).toBe(false);
      if (!insideData.ok) expect(insideData.status).toBe(403);

      const insideSub = validateTargetDir(join(dataDir, "brain", "new-sub"), [dataDir]);
      expect(insideSub.ok).toBe(false);
      if (!insideSub.ok) expect(insideSub.status).toBe(403);

      // Prefix-collision sibling directory must NOT be blocked
      const sibling = validateTargetDir(siblingDir, [dataDir]);
      expect(sibling.ok).toBe(true);

      const missing = validateTargetDir(join(root, "does-not-exist"), [dataDir]);
      expect(missing.ok).toBe(false);
      if (!missing.ok) {
        expect(missing.status).toBe(400);
        expect(missing.error).toMatch(/does not exist/i);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports defaultDir, copy (md/json), and save (md, zip, json, dir) actions end-to-end", () => {
    const root = mkdtempSync(join(tmpdir(), "agy-save-e2e-"));
    try {
      const dataDir = join(root, "antigravity");
      const home = join(root, "home");
      const downloads = join(home, "Downloads");
      const outDir = join(root, "exports");
      mkdirSync(join(dataDir, "conversations"), { recursive: true });
      mkdirSync(downloads, { recursive: true });
      mkdirSync(outDir, { recursive: true });
      const svc = makeService(dataDir);

      // defaultDir
      const def = handleBundleApiRequest({ action: "defaultDir" }, svc, "1.5.0-dev", { homeDir: home, tempDir: root });
      expect(def.ok).toBe(true);
      if (def.ok && def.action === "defaultDir") {
        expect(def.defaultDir).toBe(downloads);
        expect(def.source).toBe("downloads");
      }

      // save blocked inside dataDir
      const blocked = handleBundleApiRequest({ action: "save", sessionId: "save1111", mode: "md", outputDir: join(dataDir, "conversations") }, svc, "1.5.0-dev");
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.status).toBe(403);

      // save md
      const mdSave = handleBundleApiRequest({ action: "save", sessionId: "save1111", mode: "md", outputDir: outDir }, svc, "1.5.0-dev");
      expect(mdSave.ok).toBe(true);
      if (mdSave.ok && mdSave.action === "save") {
        expect(mdSave.filename).toBe("agy-ctx-bundle-save1111.md");
        expect(mdSave.fileCount).toBe(1);
        expect(existsSync(mdSave.savedPath)).toBe(true);
        expect(readFileSync(mdSave.savedPath, "utf8")).toContain("Forensic Session Bundle");
      }

      // save zip with round-trip verification
      const zipSave = handleBundleApiRequest({ action: "save", sessionId: "save1111", mode: "zip", outputDir: outDir }, svc, "1.5.0-dev");
      expect(zipSave.ok).toBe(true);
      if (zipSave.ok && zipSave.action === "save") {
        expect(zipSave.filename).toBe("agy-ctx-bundle-save1111.zip");
        const zipBytes = new Uint8Array(readFileSync(zipSave.savedPath));
        const entries = listZipEntries(zipBytes);
        expect(entries.has("00-overview.md")).toBe(true);
        expect(entries.has("01-parent-save1111.md")).toBe(true);
        expect(entries.has("bundle.json")).toBe(true);
        expect(entries.has("manifest.json")).toBe(false);
      }

      // save json (compact)
      const jsonSave = handleBundleApiRequest({ action: "save", sessionId: "save1111", mode: "json", compact: true, outputDir: outDir }, svc, "1.5.0-dev");
      expect(jsonSave.ok).toBe(true);
      if (jsonSave.ok && jsonSave.action === "save") {
        const text = readFileSync(jsonSave.savedPath, "utf8");
        expect(text.includes("\n")).toBe(false);
        expect((JSON.parse(text) as { meta: { totalSessions: number } }).meta.totalSessions).toBe(2);
      }

      // save dir (unpacked folder)
      const dirSave = handleBundleApiRequest({ action: "save", sessionId: "save1111", mode: "dir", outputDir: outDir }, svc, "1.5.0-dev");
      expect(dirSave.ok).toBe(true);
      if (dirSave.ok && dirSave.action === "save") {
        const names = readdirSync(dirSave.savedPath).sort();
        expect(names[0]).toBe("00-overview.md");
        expect(names[1]).toBe("01-parent-save1111.md");
        expect(names.some((n) => n.startsWith("02-sub-save2222-"))).toBe(true);
        expect(names).toContain("bundle.json");
        expect(names).not.toContain("manifest.json");
      }

      // copy md and copy json
      const copyMd = handleBundleApiRequest({ action: "copy", sessionId: "save1111", mode: "md" }, svc, "1.5.0-dev");
      expect(copyMd.ok).toBe(true);
      if (copyMd.ok && copyMd.action === "copy") {
        expect(copyMd.encoding).toBe("utf8");
        expect(copyMd.body).toContain("Forensic Session Bundle");
      }
      const copyJson = handleBundleApiRequest({ action: "copy", sessionId: "save1111", mode: "json", compact: true }, svc, "1.5.0-dev");
      expect(copyJson.ok).toBe(true);
      if (copyJson.ok && copyJson.action === "copy") {
        expect(copyJson.encoding).toBe("utf8");
        expect(copyJson.body.includes("\n")).toBe(false);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
