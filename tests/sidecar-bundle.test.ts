import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { inflateRawSync } from "node:zlib";
import {
  BundleApiService,
  handleBundleApiRequest,
  handleBundleHttpRequest,
  type BundleApiDeps,
} from "../src/sidecar/bundle-api.ts";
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

function fieldVarint(fieldNum: number, val: number): number[] {
  return [...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(val)];
}

function fieldBytes(fieldNum: number, payload: number[]): number[] {
  return [...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(payload.length), ...payload];
}

function fieldString(fieldNum: number, text: string): number[] {
  return fieldBytes(fieldNum, [...new TextEncoder().encode(text)]);
}

function makeGenBlob(fresh: number, cache: number, modelId = "MODEL_TEST", stepIdx = 0): Uint8Array {
  const usage = [
    ...fieldVarint(2, fresh),
    ...fieldVarint(3, 120),
    ...fieldVarint(5, cache),
    ...fieldVarint(9, 40),
    ...fieldVarint(10, 80),
  ];
  const inner = [
    ...fieldBytes(4, usage),
    ...fieldString(19, modelId),
    ...fieldString(21, "Test Model"),
  ];
  const packedSteps = encodeVarint(stepIdx);
  const blob = [
    ...fieldBytes(1, inner),
    ...fieldBytes(2, packedSteps),
  ];
  return new Uint8Array(blob);
}

function makePlannerStep(idx: number, createdSec: number, completedSec: number): {
  idx: number;
  step_type: number;
  status: number;
  has_error: number;
  step_payload: Uint8Array;
} {
  const ts1 = [...fieldVarint(1, createdSec)];
  const ts2 = [...fieldVarint(1, completedSec)];
  const meta = [...fieldBytes(1, ts1), ...fieldBytes(8, ts2)];
  return {
    idx,
    step_type: 15,
    status: 3,
    has_error: 0,
    step_payload: new Uint8Array(fieldBytes(5, meta)),
  };
}

function makeLiveRaw(id: string, baseSec: number, includeBust = false): LiveConversationRaw {
  const genRows = includeBust
    ? [
        { idx: 0, data: makeGenBlob(20_000, 0, "MODEL_TEST", 0) },
        { idx: 1, data: makeGenBlob(2_000, 20_000, "MODEL_TEST", 2) },
        { idx: 2, data: makeGenBlob(22_500, 0, "MODEL_TEST", 4) },
      ]
    : [
        { idx: 0, data: makeGenBlob(18_000, 0, "MODEL_TEST", 0) },
        { idx: 1, data: makeGenBlob(1_500, 18_000, "MODEL_TEST", 2) },
      ];
  const stepRows = genRows.map((g, i) => makePlannerStep(i * 2, baseSec + i * 30, baseSec + i * 30 + 4));
  return {
    genRows,
    stepRows,
    lastGenBlob: genRows[genRows.length - 1]!.data,
    signature: `sig-${id}`,
    fileMtimeMs: (baseSec + 120) * 1000,
    stepWindowStats: {
      startedAtMs: baseSec * 1000,
      endedAtMs: (baseSec + 120) * 1000,
      stepErrorCount: 0,
    },
  };
}

function makeFixtureService(): BundleApiService {
  const parentId = "root1111-aaaa-bbbb";
  const childId = "sub22222-cccc-dddd";
  const baseSec = Math.floor(Date.UTC(2026, 5, 1, 12, 0, 0) / 1000);

  const hints = new Map<string, SummaryHint>([
    [
      parentId,
      {
        conversationId: parentId,
        title: "Sample Root Session",
        workspaces: ["file:///workspace/demo"],
        stepCount: 6,
        lastModifiedTime: new Date((baseSec + 120) * 1000).toISOString(),
      },
    ],
    [
      childId,
      {
        conversationId: childId,
        title: "Sample Worker",
        workspaces: ["file:///workspace/demo"],
        parentConversationId: parentId,
        agentName: "research",
        taskTitle: "Inspect pipeline phase 1",
        stepCount: 4,
        lastModifiedTime: new Date((baseSec + 180) * 1000).toISOString(),
      },
    ],
  ]);

  const rawMap = new Map<string, LiveConversationRaw>([
    [parentId, makeLiveRaw(parentId, baseSec, true)],
    [childId, makeLiveRaw(childId, baseSec + 60, false)],
  ]);

  const deps: BundleApiDeps = {
    statDbSignature: (dbPath) => {
      for (const id of rawMap.keys()) {
        if (dbPath.endsWith(`${id}.db`)) {
          return { signature: `sig-${id}`, fileMtimeMs: baseSec * 1000 };
        }
      }
      return null;
    },
    listAllConversations: () =>
      [...rawMap.keys()].map((id) => ({
        conversationId: id,
        dbPath: `/virtual/${id}.db`,
        signature: `sig-${id}`,
        mtimeMs: baseSec * 1000,
      })),
    loadConversationLive: (_dir, id) => rawMap.get(id) ?? null,
    loadSummaryHints: () => hints,
    loadChildSessionSummaries: (_sum, pid) =>
      pid === parentId
        ? [
            {
              conversationId: childId,
              title: "Sample Worker",
              stepCount: 4,
              lastModifiedTime: new Date((baseSec + 180) * 1000).toISOString(),
              workspaceUris: ["file:///workspace/demo"],
              parentConversationId: parentId,
              agentName: "research",
              taskTitle: "Inspect pipeline phase 1",
            },
          ]
        : [],
  };

  return new BundleApiService("/virtual/conversations", "/virtual/summaries.db", undefined, deps);
}

function parseZipEntries(zip: Uint8Array): Map<string, string> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const decoder = new TextDecoder();
  expect(view.getUint32(0, true)).toBe(0x04034b50); // PK\x03\x04
  const eocdOffset = zip.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const total = view.getUint16(eocdOffset + 10, true);
  let cd = view.getUint32(eocdOffset + 16, true);
  const out = new Map<string, string>();
  for (let i = 0; i < total; i++) {
    const method = view.getUint16(cd + 10, true);
    const nameLen = view.getUint16(cd + 28, true);
    const localOffset = view.getUint32(cd + 42, true);
    const name = decoder.decode(zip.subarray(cd + 46, cd + 46 + nameLen));
    const localCompSize = view.getUint32(localOffset + 18, true);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + localNameLen + localExtraLen;
    const raw =
      method === 0
        ? zip.subarray(start, start + localCompSize)
        : new Uint8Array(inflateRawSync(zip.subarray(start, start + localCompSize)));
    out.set(name, decoder.decode(raw));
    cd += 46 + nameLen;
  }
  return out;
}

describe("sidecar /api/bundle", () => {
  it("serves md, zip, and json via GET /api/bundle with expected headers and valid ZIP payload", async () => {
    const service = makeFixtureService();

    const mdRes = handleBundleHttpRequest(
      "http://localhost/api/bundle?sessionId=root1111&mode=md",
      service,
      "1.5.0-dev",
    );
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get("Content-Type")).toBe("text/markdown; charset=utf-8");
    expect(mdRes.headers.get("Content-Disposition")).toBe('attachment; filename="agy-ctx-bundle-root1111.md"');
    expect(mdRes.headers.get("Cache-Control")).toBe("no-store");
    expect(mdRes.headers.get("X-Bundle-Filename")).toBe("agy-ctx-bundle-root1111.md");
    expect(mdRes.headers.get("X-Bundle-Root-Id")).toBe("root1111-aaaa-bbbb");
    expect(mdRes.headers.get("X-Bundle-Sessions")).toBe("2");
    const mdText = await mdRes.text();
    expect(mdText).toContain("Forensic Session Bundle (Single File)");
    expect(mdText).toContain("CACHE_BUST");

    const zipRes = handleBundleHttpRequest(
      "http://localhost/api/bundle?sessionId=root1111&mode=zip",
      service,
      "1.5.0-dev",
    );
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get("Content-Type")).toBe("application/zip");
    expect(zipRes.headers.get("X-Bundle-Filename")).toBe("agy-ctx-bundle-root1111.zip");
    const zipBytes = new Uint8Array(await zipRes.arrayBuffer());
    const entries = parseZipEntries(zipBytes);
    const names = [...entries.keys()];
    expect(names[0]).toBe("00-overview.md");
    expect(names[1]).toBe("01-parent-root1111.md");
    expect(names[2]).toMatch(/^02-sub-sub22222-.*phase-1\.md$/);
    expect(names[3]).toBe("bundle.json");
    expect(names).not.toContain("manifest.json");

    const jsonRes = handleBundleHttpRequest(
      "http://localhost/api/bundle?sessionId=root1111&mode=json",
      service,
      "1.5.0-dev",
    );
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    const fullJsonText = await jsonRes.text();
    expect(fullJsonText.includes("\n")).toBe(true);
    const parsed = JSON.parse(fullJsonText) as { meta: { inspectorVersion: string; totalSessions: number } };
    expect(parsed.meta.inspectorVersion).toBe("1.5.0-dev");
    expect(parsed.meta.totalSessions).toBe(2);
  });

  it("supports compact=1 and auto-climb vs noClimb=1", async () => {
    const service = makeFixtureService();

    // Auto-climb from child prefix to root parent + compact minified JSON
    const climbedRes = handleBundleHttpRequest(
      "http://localhost/api/bundle?sessionId=sub22222&mode=json&compact=1",
      service,
      "1.5.0-dev",
    );
    expect(climbedRes.status).toBe(200);
    expect(climbedRes.headers.get("X-Bundle-Root-Id")).toBe("root1111-aaaa-bbbb");
    expect(climbedRes.headers.get("X-Bundle-Sessions")).toBe("2");
    expect(climbedRes.headers.get("X-Bundle-Filename")).toBe("agy-ctx-bundle-root1111.json");
    const compactJson = await climbedRes.text();
    expect(compactJson.includes("\n")).toBe(false);

    // Locked to child node via noClimb=1
    const lockedRes = handleBundleHttpRequest(
      "http://localhost/api/bundle?sessionId=sub22222&mode=json&noClimb=1",
      service,
      "1.5.0-dev",
    );
    expect(lockedRes.status).toBe(200);
    expect(lockedRes.headers.get("X-Bundle-Root-Id")).toBe("sub22222-cccc-dddd");
    expect(lockedRes.headers.get("X-Bundle-Sessions")).toBe("1");
    expect(lockedRes.headers.get("X-Bundle-Filename")).toBe("agy-ctx-bundle-sub22222.json");
  });

  it("returns 400 on missing sessionId / invalid mode and 404 on unknown session", async () => {
    const service = makeFixtureService();

    const missingId = handleBundleHttpRequest("http://localhost/api/bundle", service);
    expect(missingId.status).toBe(400);
    expect((await missingId.json() as { error: string }).error).toMatch(/sessionId/i);

    const badMode = handleBundleHttpRequest(
      "http://localhost/api/bundle?sessionId=root1111&mode=tar",
      service,
    );
    expect(badMode.status).toBe(400);
    expect((await badMode.json() as { error: string }).error).toMatch(/mode/i);

    const notFound = handleBundleHttpRequest(
      "http://localhost/api/bundle?sessionId=doesnotexist",
      service,
    );
    expect(notFound.status).toBe(404);
    expect((await notFound.json() as { error: string }).error).toMatch(/not found/i);
  });

  it("adapts cleanly to SidecarApp.api via base64/utf8 envelope", () => {
    const service = makeFixtureService();
    const res = handleBundleApiRequest(
      { sessionId: "sub22222", mode: "zip", compact: true },
      service,
      "1.5.0-dev",
    );
    expect(res.ok).toBe(true);
    if (!res.ok || res.action === "defaultDir" || res.action === "save") return;
    expect(res.encoding).toBe("base64");
    expect(res.filename).toBe("agy-ctx-bundle-root1111.zip");
    expect(res.totalSessions).toBe(2);
    expect(res.headers["X-Bundle-Filename"]).toBe("agy-ctx-bundle-root1111.zip");
    const decoded = new Uint8Array(Buffer.from(res.body, "base64"));
    const entries = parseZipEntries(decoded);
    expect(entries.has("bundle.json")).toBe(true);
    expect(entries.has("manifest.json")).toBe(false);
  });

  it("ships bundle-ui.js inside dist/plugin/sidecars/monitor", () => {
    const uiPath = join(process.cwd(), "dist", "plugin", "sidecars", "monitor", "bundle-ui.js");
    expect(existsSync(uiPath)).toBe(true);
  });

  it("handles defaultDir without sessionId and resolves blank outputDir on save", () => {
    const service = makeFixtureService();
    const root = mkdtempSync(join(tmpdir(), "agy-defdir-reg-"));
    try {
      const home = join(root, "home");
      const downloads = join(home, "Downloads");
      mkdirSync(downloads, { recursive: true });

      const defRes = handleBundleApiRequest({ action: "defaultDir" }, service, "1.5.0-dev", {
        homeDir: home,
        tempDir: root,
      });
      expect(defRes.ok).toBe(true);
      if (defRes.ok && defRes.action === "defaultDir") {
        expect(defRes.defaultDir).toBe(downloads);
        expect(defRes.source).toBe("downloads");
      }

      const saveRes = handleBundleApiRequest(
        { action: "save", sessionId: "root1111", mode: "md", outputDir: "" },
        service,
        "1.5.0-dev",
        { homeDir: home, tempDir: root },
      );
      expect(saveRes.ok).toBe(true);
      if (saveRes.ok && saveRes.action === "save") {
        expect(saveRes.targetDir).toBe(downloads);
        expect(saveRes.savedPath).toBe(join(downloads, "agy-ctx-bundle-root1111.md"));
        expect(existsSync(saveRes.savedPath)).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("bundle-ui fills preloaded defaultDir, handles Default click, and surfaces errors visibly", async () => {
    const makeEl = (id: string) => {
      const listeners = new Map<string, Array<(e?: unknown) => void>>();
      const classes = new Set<string>(id === "exportPopover" || id === "exportFeedback" ? ["hidden"] : []);
      return {
        id,
        value: "",
        placeholder: "",
        textContent: "",
        title: "",
        disabled: false,
        checked: false,
        className: "",
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          toggle: (c: string, force?: boolean) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : force ? classes.add(c) : classes.delete(c)),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: () => {},
        addEventListener: (ev: string, fn: (e?: unknown) => void) => {
          listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
        },
        dispatch: async (ev: string) => {
          for (const fn of listeners.get(ev) ?? []) await fn({ stopPropagation: () => {}, target: { closest: () => null } });
        },
        querySelectorAll: () => [],
        contains: () => false,
        focus: () => {},
      };
    };

    const ids = [
      "exportWrap", "exportBtn", "exportBtnLabel", "exportPopover", "exportScope",
      "exportDirInput", "exportDirSource", "exportDirResetBtn", "exportNoClimbWrap",
      "exportNoClimbChk", "exportCompactChk", "exportFeedback", "exportFeedbackMsg",
      "exportPathRow", "exportSavedPath", "exportCopyPathBtn",
    ];
    const elements = new Map(ids.map((id) => [id, makeEl(id)]));
    let apiMode: "ok" | "fail" = "ok";
    const doc = {
      activeElement: null,
      getElementById: (id: string) => elements.get(id) ?? null,
      addEventListener: () => {},
    };
    const win: Record<string, unknown> = {
      __AGY_DEFAULT_EXPORT_DIR__: "/virtual/Downloads",
      __AGY_DEFAULT_EXPORT_SOURCE__: "downloads",
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      fetch: async () =>
        apiMode === "ok"
          ? { ok: true, status: 200, json: async () => ({ ok: true, status: 200, action: "defaultDir", defaultDir: "/virtual/Home", source: "home" }) }
          : { ok: false, status: 400, json: async () => ({ ok: false, status: 400, error: "defaultDir unavailable" }) },
    };

    const source = readFileSync(join(process.cwd(), "src", "sidecar", "bundle-ui.js"), "utf8");
    vm.runInNewContext(source, { window: win, document: doc, Node: class {}, Element: class {}, setTimeout, clearTimeout });
    const ui = win.BundleUI as { init: (h: unknown) => void; bind: () => void; onState: (s: unknown) => void };
    ui.init({ getFetcher: () => win.fetch });
    ui.bind();
    ui.onState({ session: { conversationId: "root1111-aaaa-bbbb" }, rootConversationId: "root1111-aaaa-bbbb", rootSubagentCount: 1 });

    // Preload fills immediately without waiting for API roundtrip
    expect(elements.get("exportDirInput")!.value).toBe("/virtual/Downloads");
    expect(elements.get("exportDirSource")!.textContent).toBe("Default: downloads");

    // Clicking Default refreshes via API
    await elements.get("exportDirResetBtn")!.dispatch("click");
    await new Promise((r) => setTimeout(r, 15));
    expect(elements.get("exportDirInput")!.value).toBe("/virtual/Home");
    expect(elements.get("exportDirSource")!.textContent).toBe("Default: home");

    // Failure surfaces explicit error and fallback placeholder (never stuck loading)
    apiMode = "fail";
    await elements.get("exportDirResetBtn")!.dispatch("click");
    await new Promise((r) => setTimeout(r, 15));
    expect(elements.get("exportDirInput")!.placeholder).toBe("Enter folder path (or leave blank for default)");
    expect(elements.get("exportFeedback")!.className).toContain("is-err");
    expect(elements.get("exportFeedbackMsg")!.textContent).toBe("defaultDir unavailable");
  });
});
