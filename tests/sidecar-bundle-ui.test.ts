import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

type FakeEl = {
  id: string;
  value: string;
  placeholder: string;
  textContent: string;
  title: string;
  disabled: boolean;
  checked: boolean;
  className: string;
  classList: {
    add: (c: string) => void;
    remove: (c: string) => void;
    toggle: (c: string, force?: boolean) => void;
    contains: (c: string) => boolean;
  };
  setAttribute: () => void;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  dispatch: (ev: string, event?: unknown) => Promise<void>;
  querySelectorAll: () => never[];
  contains: () => boolean;
  focus: () => void;
};

function createHarness(fetcher: (url: string, init: { body: string }) => Promise<unknown>) {
  const makeEl = (id: string): FakeEl => {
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
        add: (c) => { classes.add(c); },
        remove: (c) => { classes.delete(c); },
        toggle: (c, force) => {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) classes.add(c);
          else classes.delete(c);
        },
        contains: (c) => classes.has(c),
      },
      setAttribute: () => {},
      addEventListener: (ev, fn) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
      },
      dispatch: async (ev, event) => {
        for (const fn of listeners.get(ev) ?? []) {
          await fn(event ?? { stopPropagation: () => {}, target: { closest: () => null } });
        }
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
  const copied: string[] = [];

  const doc = {
    activeElement: null,
    body: { appendChild: () => {}, removeChild: () => {} },
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: () => ({
      value: "", style: {}, setAttribute: () => {}, focus: () => {}, select: () => {},
    }),
    execCommand: () => true,
    addEventListener: () => {},
  };

  const win: Record<string, unknown> = {
    __AGY_DEFAULT_EXPORT_DIR__: "/virtual/Downloads",
    __AGY_DEFAULT_EXPORT_SOURCE__: "downloads",
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: fetcher,
  };

  const nav = {
    clipboard: {
      writeText: async (text: string) => { copied.push(text); },
    },
  };

  class FakeNode {}
  class FakeElement extends FakeNode {}

  const source = readFileSync(join(process.cwd(), "src", "sidecar", "bundle-ui.js"), "utf8");
  vm.runInNewContext(source, {
    window: win,
    document: doc,
    navigator: nav,
    Node: FakeNode,
    Element: FakeElement,
    setTimeout,
    clearTimeout,
  });

  const ui = win.BundleUI as { init: (h: unknown) => void; bind: () => void; onState: (s: unknown) => void };
  ui.init({ getFetcher: () => win.fetch });
  ui.bind();
  ui.onState({
    session: { conversationId: "root1111-aaaa-bbbb" },
    rootConversationId: "root1111-aaaa-bbbb",
    rootSubagentCount: 1,
  });

  const clickAction = async (action: string) => {
    const fakeBtn = { getAttribute: (k: string) => (k === "data-export-action" ? action : null) };
    const fakeTarget = Object.assign(new FakeElement(), { closest: () => fakeBtn });
    await elements.get("exportPopover")!.dispatch("click", {
      stopPropagation: () => {},
      target: fakeTarget,
    });
    await new Promise((r) => setTimeout(r, 15));
  };

  return { elements, copied, clickAction };
}

describe("sidecar bundle-ui response handling and regression guards", () => {
  it("copies Markdown, JSON, and saves ZIP with standard Fetch Response (.text/.json)", async () => {
    const h = createHarness(async (_url, init) => {
      const req = JSON.parse(init.body) as { action: string; mode?: string };
      if (req.action === "copy" && req.mode === "md") {
        return new Response(
          JSON.stringify({ ok: true, status: 200, action: "copy", mode: "md", encoding: "utf8", body: "# Forensic Bundle MD", byteLength: 20 }),
          { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } },
        );
      }
      if (req.action === "copy" && req.mode === "json") {
        return new Response(
          JSON.stringify({ ok: true, status: 200, action: "copy", mode: "json", encoding: "utf8", body: '{"meta":{"schemaVersion":1}}', byteLength: 28 }),
          { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, status: 200, action: "save", mode: "zip", savedPath: "/virtual/Downloads/agy-ctx-bundle-root1111.zip", filename: "agy-ctx-bundle-root1111.zip", bytes: 4096, fileCount: 1, targetDir: "/virtual/Downloads" }),
        { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } },
      );
    });

    await h.clickAction("copy-md");
    expect(h.copied[0]).toBe("# Forensic Bundle MD");
    expect(h.elements.get("exportFeedback")!.className).toContain("is-ok");
    expect(h.elements.get("exportFeedbackMsg")!.textContent).toContain("Copied Markdown");

    await h.clickAction("copy-json");
    expect(h.copied[1]).toBe('{"meta":{"schemaVersion":1}}');
    expect(h.elements.get("exportFeedbackMsg")!.textContent).toContain("Copied JSON");

    await h.clickAction("zip");
    expect(h.elements.get("exportFeedback")!.className).toContain("is-ok");
    expect(h.elements.get("exportFeedbackMsg")!.textContent).toContain("Saved agy-ctx-bundle-root1111.zip");
    expect(h.elements.get("exportSavedPath")!.textContent).toBe("/virtual/Downloads/agy-ctx-bundle-root1111.zip");
  });

  it("handles sidecar_sdk minimal Response (.json only) and plain pre-parsed JSON object", async () => {
    const hMinimal = createHarness(async (_url, init) => {
      const req = JSON.parse(init.body) as { action: string; mode?: string };
      return {
        ok: true,
        status: 200,
        json: async () =>
          req.action === "save"
            ? { ok: true, status: 200, action: "save", mode: "zip", savedPath: "/virtual/Downloads/out.zip", filename: "out.zip", bytes: 2048, fileCount: 1, targetDir: "/virtual/Downloads" }
            : { ok: true, status: 200, action: "copy", mode: req.mode, encoding: "utf8", body: "# SDK Minimal MD", byteLength: 16 },
      };
    });

    await hMinimal.clickAction("copy-md");
    expect(hMinimal.copied[0]).toBe("# SDK Minimal MD");
    expect(hMinimal.elements.get("exportFeedbackMsg")!.textContent).toContain("Copied Markdown");

    await hMinimal.clickAction("zip");
    expect(hMinimal.elements.get("exportSavedPath")!.textContent).toBe("/virtual/Downloads/out.zip");

    // Plain object returned directly by custom bridge
    const hPlain = createHarness(async () => ({
      ok: true, status: 200, action: "copy", mode: "json", encoding: "utf8", body: '{"plain":true}', byteLength: 14,
    }));
    await hPlain.clickAction("copy-json");
    expect(hPlain.copied[0]).toBe('{"plain":true}');
    expect(hPlain.elements.get("exportFeedbackMsg")!.textContent).toContain("Copied JSON");
  });

  it("handles raw markdown text fallback and turns null/corrupt payloads into friendly errors", async () => {
    const hRaw = createHarness(async () =>
      new Response("# Raw Markdown Reply", { status: 200, headers: { "Content-Type": "text/markdown; charset=utf-8" } }),
    );
    await hRaw.clickAction("copy-md");
    expect(hRaw.copied[0]).toBe("# Raw Markdown Reply");
    expect(hRaw.elements.get("exportFeedback")!.className).toContain("is-ok");

    // Null JSON body (previous regression) must NEVER throw "Cannot read properties of null"
    const hNull = createHarness(async () => ({
      ok: true,
      status: 200,
      json: async () => null,
    }));
    await hNull.clickAction("copy-md");
    expect(hNull.elements.get("exportFeedback")!.className).toContain("is-err");
    expect(hNull.elements.get("exportFeedbackMsg")!.textContent).not.toMatch(/Cannot read properties of null/i);
    expect(hNull.elements.get("exportFeedbackMsg")!.textContent).toMatch(/Unexpected response/i);

    // Non-JSON garbage on save produces clear error
    const hGarbage = createHarness(async () =>
      new Response("<html>error</html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    );
    await hGarbage.clickAction("zip");
    expect(hGarbage.elements.get("exportFeedback")!.className).toContain("is-err");
    expect(hGarbage.elements.get("exportFeedbackMsg")!.textContent).toMatch(/Unexpected response/i);

    // Missing body field on copy object produces clear diagnostic error
    const hMissingBody = createHarness(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, status: 200, mode: "md" }),
    }));
    await hMissingBody.clickAction("copy-md");
    expect(hMissingBody.elements.get("exportFeedback")!.className).toContain("is-err");
    expect(hMissingBody.elements.get("exportFeedbackMsg")!.textContent).toMatch(/Invalid copy payload/i);
  });

  it("fills preloaded defaultDir, refreshes on Default click, and surfaces defaultDir errors", async () => {
    let apiMode: "ok" | "fail" = "ok";
    const h = createHarness(async () =>
      apiMode === "ok"
        ? { ok: true, status: 200, json: async () => ({ ok: true, status: 200, action: "defaultDir", defaultDir: "/virtual/Home", source: "home" }) }
        : { ok: false, status: 400, json: async () => ({ ok: false, status: 400, error: "defaultDir unavailable" }) },
    );

    expect(h.elements.get("exportDirInput")!.value).toBe("/virtual/Downloads");
    expect(h.elements.get("exportDirSource")!.textContent).toBe("Default: downloads");

    await h.elements.get("exportDirResetBtn")!.dispatch("click");
    await new Promise((r) => setTimeout(r, 15));
    expect(h.elements.get("exportDirInput")!.value).toBe("/virtual/Home");
    expect(h.elements.get("exportDirSource")!.textContent).toBe("Default: home");

    apiMode = "fail";
    await h.elements.get("exportDirResetBtn")!.dispatch("click");
    await new Promise((r) => setTimeout(r, 15));
    expect(h.elements.get("exportDirInput")!.placeholder).toBe("Enter folder path (or leave blank for default)");
    expect(h.elements.get("exportFeedback")!.className).toContain("is-err");
    expect(h.elements.get("exportFeedbackMsg")!.textContent).toBe("defaultDir unavailable");
  });

  it("handles raw BundleDocument JSON responses (text, object, compact) and envelope in Copy JSON", async () => {
    const rawDoc = {
      meta: { schemaVersion: 1, rootShortId: "root1111" },
      overview: { kpis: { totalTurns: 2 } },
      mine: { header: { validSessions: 1 } },
      sessions: [{ role: "parent" }],
    };

    // 1. Raw HTTP JSON text (preserves exact formatting)
    const rawPretty = JSON.stringify(rawDoc, null, 2);
    const hText = createHarness(async () =>
      new Response(rawPretty, { status: 200, headers: { "Content-Type": "application/json; charset=utf-8" } }),
    );
    await hText.clickAction("copy-json");
    expect(hText.copied[0]).toBe(rawPretty);
    expect(JSON.parse(hText.copied[0]!)).toEqual(rawDoc);
    expect(hText.elements.get("exportFeedback")!.className).toContain("is-ok");
    expect(hText.elements.get("exportFeedbackMsg")!.textContent).toMatch(/^Copied JSON \(/);

    // 2. Pre-parsed object (normal indented)
    const hObj = createHarness(async () => rawDoc);
    await hObj.clickAction("copy-json");
    expect(hObj.copied[0]).toContain("\n");
    expect(JSON.parse(hObj.copied[0]!)).toEqual(rawDoc);
    expect(hObj.elements.get("exportFeedbackMsg")!.textContent).toMatch(/^Copied JSON \(/);

    // 3. Pre-parsed object with Compact checked (minified)
    const hCompact = createHarness(async () => rawDoc);
    const chk = hCompact.elements.get("exportCompactChk")!;
    chk.checked = true;
    await chk.dispatch("change", { target: chk });
    await hCompact.clickAction("copy-json");
    expect(hCompact.copied[0]).not.toContain("\n");
    expect(JSON.parse(hCompact.copied[0]!)).toEqual(rawDoc);
    expect(hCompact.elements.get("exportFeedbackMsg")!.textContent).toMatch(/^Copied JSON \(/);

    // 4. Envelope { ok: true, body: "{...}" }
    const envBody = JSON.stringify(rawDoc);
    const hEnv = createHarness(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, status: 200, action: "copy", mode: "json", encoding: "utf8", body: envBody, byteLength: envBody.length }),
    }));
    await hEnv.clickAction("copy-json");
    expect(hEnv.copied[0]).toBe(envBody);
    expect(JSON.parse(hEnv.copied[0]!)).toEqual(rawDoc);
    expect(hEnv.elements.get("exportFeedbackMsg")!.textContent).toMatch(/^Copied JSON \(/);
  });
});
