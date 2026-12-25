import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

interface FakeElement {
  textContent: string;
  title: string;
  disabled: boolean;
  attrs: Map<string, string>;
  classes: Set<string>;
  listeners: Map<string, Set<() => void>>;
  classList: {
    toggle: (name: string, force?: boolean) => boolean;
    contains: (name: string) => boolean;
  };
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  addEventListener: (event: string, fn: () => void) => void;
  removeEventListener: (event: string, fn: () => void) => void;
  click: () => void;
}

interface RefreshControllerInstance {
  bind: () => void;
  destroy: () => void;
  sync: () => void;
  onStaleChange: () => void;
  onVisibilityChange: () => void;
  refreshAll: (opts?: { force?: boolean }) => Promise<void>;
  manualRefresh: () => Promise<void>;
  toggleAuto: () => void;
  setAutoEnabled: (enabled: boolean) => void;
  isAutoEnabled: () => boolean;
  isRefreshing: () => boolean;
  isTimerArmed: () => boolean;
  getDeadlineMs: () => number | null;
  getRemainingSeconds: () => number | null;
}

interface RefreshControllerModule {
  AUTO_REFRESH_DELAY_MS: number;
  AUTO_REFRESH_STORAGE_KEY: string;
  create: (opts: Record<string, unknown>) => RefreshControllerInstance;
}

const SCRIPT_PATH = resolve(process.cwd(), "src/sidecar/refresh-controller.js");
const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, "utf8");

function loadModule(): RefreshControllerModule {
  const sandbox = { window: {} as Record<string, unknown> };
  vm.runInNewContext(SCRIPT_SOURCE, sandbox, { filename: "refresh-controller.js" });
  return sandbox.window.RefreshController as RefreshControllerModule;
}

function makeElement(): FakeElement {
  const attrs = new Map<string, string>();
  const classes = new Set<string>();
  const listeners = new Map<string, Set<() => void>>();
  return {
    textContent: "",
    title: "",
    disabled: false,
    attrs,
    classes,
    listeners,
    classList: {
      toggle(name: string, force?: boolean): boolean {
        const next = force === undefined ? !classes.has(name) : Boolean(force);
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains(name: string): boolean {
        return classes.has(name);
      },
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
    },
    getAttribute(k: string): string | null {
      return attrs.get(k) ?? null;
    },
    addEventListener(event: string, fn: () => void) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(fn);
    },
    removeEventListener(event: string, fn: () => void) {
      listeners.get(event)?.delete(fn);
    },
    click() {
      for (const fn of listeners.get("click") ?? []) fn();
    },
  };
}

class FakeClock {
  nowMs = 100_000;
  private nextId = 1;
  private timers = new Map<number, { fireAt: number; fn: () => void }>();

  now = () => this.nowMs;

  setTimeout = (fn: () => void, ms: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { fireAt: this.nowMs + Math.max(0, ms), fn });
    return id;
  };

  clearTimeout = (id: number): void => {
    this.timers.delete(id);
  };

  pendingCount(): number {
    return this.timers.size;
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      let nextEntry: { id: number; fireAt: number; fn: () => void } | null = null;
      for (const [id, entry] of this.timers.entries()) {
        if (entry.fireAt <= target && (!nextEntry || entry.fireAt < nextEntry.fireAt)) {
          nextEntry = { id, ...entry };
        }
      }
      if (!nextEntry) break;
      this.timers.delete(nextEntry.id);
      this.nowMs = nextEntry.fireAt;
      nextEntry.fn();
      await Promise.resolve();
    }
    this.nowMs = target;
  }
}

function makeHarness(opts?: {
  storage?: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void } | null;
  activeTab?: "live" | "turns" | "mine" | "ttl";
  visibility?: "visible" | "hidden";
}) {
  const mod = loadModule();
  const clock = new FakeClock();
  const btn = makeElement();
  const label = makeElement();
  const toggle = makeElement();
  const elements: Record<string, FakeElement> = {
    globalRefreshBtn: btn,
    globalRefreshLabel: label,
    autoRefreshToggle: toggle,
  };

  let activeTab: "live" | "turns" | "mine" | "ttl" = opts?.activeTab ?? "live";
  let visibility: "visible" | "hidden" = opts?.visibility ?? "visible";
  let ttlLoading = false;
  let mineLoading = false;
  let visListener: (() => void) | null = null;

  const storeMap = new Map<string, string>();
  const storage =
    opts && "storage" in opts
      ? opts.storage
      : {
          getItem: (k: string) => storeMap.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storeMap.set(k, v);
          },
        };

  const calls = {
    pollState: 0,
    fetchTtl: [] as boolean[],
    refreshMine: [] as boolean[],
    breakdown: [] as boolean[],
    hygiene: [] as boolean[],
    subagents: [] as boolean[],
    markRootSynced: [] as Array<{ sig: string; count: number }>,
  };

  const state = {
    breakdownOpen: false,
    breakdownStale: false,
    hygieneOpen: false,
    hygieneStale: false,
    subOpen: false,
    subStale: false,
    lastState: { rootSignature: "sig-2", rootSubagentCount: 3 },
  };

  const controller = mod.create({
    getElementById: (id: string) => elements[id] ?? null,
    getStorage: () => storage,
    getVisibilityState: () => visibility,
    addVisibilityListener: (fn: () => void) => { visListener = fn; },
    removeVisibilityListener: (fn: () => void) => { if (visListener === fn) visListener = null; },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    getActiveTab: () => activeTab,
    isTtlLoading: () => ttlLoading,
    isMineLoading: () => mineLoading,
    pollState: async () => { calls.pollState += 1; return true; },
    fetchTtlCurve: async (force: boolean) => { calls.fetchTtl.push(force); },
    refreshMine: async (force: boolean) => { calls.refreshMine.push(force); },
    getPanels: () => ({
      breakdown: {
        isOpen: () => state.breakdownOpen,
        isStale: () => state.breakdownOpen && state.breakdownStale,
        refresh: async (force: boolean) => { calls.breakdown.push(force); state.breakdownStale = false; return true; },
      },
      hygiene: {
        isOpen: () => state.hygieneOpen,
        isStale: () => state.hygieneOpen && state.hygieneStale,
        refresh: async (force: boolean) => { calls.hygiene.push(force); state.hygieneStale = false; return true; },
      },
      subagents: {
        isOpen: () => state.subOpen,
        isStale: () => state.subOpen && state.subStale,
        refresh: async (force: boolean) => { calls.subagents.push(force); state.subStale = false; return true; },
        markRootSynced: (sig: string, count: number) => { calls.markRootSynced.push({ sig, count }); },
      },
    }),
    getLastState: () => state.lastState,
  });

  controller.bind();

  return {
    mod, clock, btn, label, toggle, storeMap, calls, state, controller,
    setTab(next: "live" | "turns" | "mine" | "ttl") { activeTab = next; controller.sync(); },
    setVisibility(next: "visible" | "hidden") { visibility = next; visListener?.(); },
    setTtlLoading(next: boolean) { ttlLoading = next; controller.sync(); },
    setMineLoading(next: boolean) { mineLoading = next; controller.sync(); },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

describe("refresh-controller", () => {
  test("defaults Auto to ON and persists OFF/ON transitions in localStorage", () => {
    const h = makeHarness();
    expect(h.mod.AUTO_REFRESH_DELAY_MS).toBe(30_000);
    expect(h.mod.AUTO_REFRESH_STORAGE_KEY).toBe("ag_ctx_auto_refresh");
    expect(h.controller.isAutoEnabled()).toBe(true);
    expect(h.toggle.getAttribute("aria-pressed")).toBe("true");
    expect(h.toggle.classList.contains("is-on")).toBe(true);
    expect(h.toggle.title).toBe("Auto-refresh open panels 30s after updates");

    h.toggle.click();
    expect(h.controller.isAutoEnabled()).toBe(false);
    expect(h.storeMap.get("ag_ctx_auto_refresh")).toBe("false");
    expect(h.toggle.getAttribute("aria-pressed")).toBe("false");
    expect(h.toggle.classList.contains("is-on")).toBe(false);

    // New controller reads persisted OFF value
    const persistedStorage = {
      getItem: (k: string) => h.storeMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        h.storeMap.set(k, v);
      },
    };
    const h2 = makeHarness({ storage: persistedStorage });
    expect(h2.controller.isAutoEnabled()).toBe(false);
    h2.toggle.click();
    expect(h2.controller.isAutoEnabled()).toBe(true);
    expect(h.storeMap.get("ag_ctx_auto_refresh")).toBe("true");

    // Unavailable/throwing storage falls back safely to ON
    const h3 = makeHarness({
      storage: {
        getItem: () => {
          throw new Error("storage blocked");
        },
        setItem: () => {
          throw new Error("storage blocked");
        },
      },
    });
    expect(h3.controller.isAutoEnabled()).toBe(true);
    h3.toggle.click();
    expect(h3.controller.isAutoEnabled()).toBe(false);
  });

  test("triggers auto-refresh after 30s with force: false while manual click cancels timer and uses force: true", async () => {
    const h = makeHarness();
    h.state.breakdownOpen = true;
    h.state.breakdownStale = true;
    h.state.subOpen = true;
    h.state.subStale = true;
    h.controller.onStaleChange();

    expect(h.controller.isTimerArmed()).toBe(true);
    expect(h.label.textContent).toBe("↻ Refresh · 30s");
    expect(h.btn.classList.contains("is-stale")).toBe(true);
    expect(h.btn.title).toContain("30s");

    await h.clock.advanceBy(1_000);
    expect(h.label.textContent).toBe("↻ Refresh · 29s");

    await h.clock.advanceBy(29_000);
    await flushMicrotasks();

    expect(h.controller.isTimerArmed()).toBe(false);
    expect(h.calls.pollState).toBe(1);
    expect(h.calls.breakdown).toEqual([false]);
    expect(h.calls.subagents).toEqual([false]);
    expect(h.calls.hygiene).toEqual([]);
    expect(h.calls.markRootSynced).toEqual([{ sig: "sig-2", count: 3 }]);
    expect(h.label.textContent).toBe("↻ Refresh");
    expect(h.btn.classList.contains("is-stale")).toBe(false);

    // Manual refresh cancels armed timer and calls force: true
    h.state.breakdownStale = true;
    h.controller.onStaleChange();
    expect(h.controller.isTimerArmed()).toBe(true);

    h.btn.click();
    expect(h.controller.isTimerArmed()).toBe(false);
    expect(h.clock.pendingCount()).toBe(0);
    await flushMicrotasks();

    expect(h.calls.pollState).toBe(2);
    expect(h.calls.breakdown).toEqual([false, true]);
    expect(h.calls.subagents).toEqual([false, true]);
  });

  test("throttles bursts without resetting deadline on repeated onStaleChange signals", async () => {
    const h = makeHarness();
    h.state.breakdownOpen = true;
    h.state.breakdownStale = true;
    h.controller.onStaleChange();

    const initialDeadline = h.controller.getDeadlineMs();
    expect(initialDeadline).toBe(h.clock.nowMs + 30_000);

    await h.clock.advanceBy(12_000);
    h.state.hygieneOpen = true;
    h.state.hygieneStale = true;
    h.controller.onStaleChange();
    h.controller.onStaleChange();

    expect(h.controller.getDeadlineMs()).toBe(initialDeadline);
    expect(h.label.textContent).toBe("↻ Refresh · 18s");

    await h.clock.advanceBy(18_000);
    await flushMicrotasks();

    expect(h.calls.pollState).toBe(1);
    expect(h.calls.breakdown).toEqual([false]);
    expect(h.calls.hygiene).toEqual([false]);
  });

  test("cancels timer on Auto OFF, accordion close, TTL Curve tab, and hidden visibility, then rearms when eligible again", async () => {
    const h = makeHarness();
    h.state.subOpen = true;
    h.state.subStale = true;
    h.controller.onStaleChange();
    expect(h.controller.isTimerArmed()).toBe(true);
    expect(h.label.textContent).toBe("↻ Refresh · 30s");

    // Auto OFF cancels timer and keeps Updates label
    h.toggle.click();
    expect(h.controller.isTimerArmed()).toBe(false);
    expect(h.clock.pendingCount()).toBe(0);
    expect(h.label.textContent).toBe("↻ Refresh · Updates");

    // Turns stale with Auto OFF shows New turns label
    h.state.breakdownOpen = true;
    h.state.breakdownStale = true;
    h.controller.onStaleChange();
    expect(h.label.textContent).toBe("↻ Refresh · New turns");

    // Re-enabling Auto while stale rearms 30s cycle
    h.toggle.click();
    expect(h.controller.isTimerArmed()).toBe(true);
    expect(h.label.textContent).toBe("↻ Refresh · 30s");

    // Switching to TTL Curve cancels timer and clears stale button style
    h.setTab("ttl");
    expect(h.controller.isTimerArmed()).toBe(false);
    expect(h.clock.pendingCount()).toBe(0);
    expect(h.label.textContent).toBe("↻ Refresh");
    expect(h.btn.classList.contains("is-stale")).toBe(false);

    // Manual refresh on TTL Curve calls fetchTtlCurve(true)
    h.btn.click();
    await flushMicrotasks();
    expect(h.calls.fetchTtl).toEqual([true]);

    // Switching to Mine tab cancels timer, never arms Auto, and manual refresh calls refreshMine(true)
    h.setTab("turns");
    expect(h.controller.isTimerArmed()).toBe(true);
    h.setTab("mine");
    expect(h.controller.isTimerArmed()).toBe(false);
    expect(h.clock.pendingCount()).toBe(0);
    expect(h.label.textContent).toBe("↻ Refresh");
    expect(h.btn.classList.contains("is-stale")).toBe(false);
    h.controller.onStaleChange();
    expect(h.controller.isTimerArmed()).toBe(false);

    h.setMineLoading(true);
    expect(h.btn.disabled).toBe(true);
    expect(h.label.textContent).toBe("↻ Refreshing…");
    h.setMineLoading(false);
    expect(h.btn.disabled).toBe(false);

    h.btn.click();
    await flushMicrotasks();
    expect(h.calls.refreshMine).toEqual([true]);

    // Returning to Turns & AUC rearms timer
    h.setTab("turns");
    expect(h.controller.isTimerArmed()).toBe(true);
    expect(h.label.textContent).toBe("↻ Refresh · 30s");

    // Hidden visibility cancels timer; returning visible rearms fresh 30s cycle
    await h.clock.advanceBy(10_000);
    expect(h.label.textContent).toBe("↻ Refresh · 20s");
    h.setVisibility("hidden");
    expect(h.controller.isTimerArmed()).toBe(false);
    expect(h.clock.pendingCount()).toBe(0);

    await h.clock.advanceBy(40_000);
    expect(h.calls.pollState).toBe(0);

    h.setVisibility("visible");
    expect(h.controller.isTimerArmed()).toBe(true);
    expect(h.label.textContent).toBe("↻ Refresh · 30s");

    // Closing stale accordions cancels timer and restores normal label
    h.state.breakdownOpen = false;
    h.state.subOpen = false;
    h.controller.onStaleChange();
    expect(h.controller.isTimerArmed()).toBe(false);
    expect(h.clock.pendingCount()).toBe(0);
    expect(h.label.textContent).toBe("↻ Refresh");
    expect(h.btn.classList.contains("is-stale")).toBe(false);
  });

  test("shows Refreshing… and disables button while refresh is in flight", async () => {
    const mod = loadModule();
    const clock = new FakeClock();
    const btn = makeElement();
    const label = makeElement();
    let resolvePoll!: (ok: boolean) => void;
    const controller = mod.create({
      getElementById: (id: string) =>
        id === "globalRefreshBtn" ? btn : id === "globalRefreshLabel" ? label : null,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      getActiveTab: () => "live",
      pollState: () =>
        new Promise<boolean>((r) => {
          resolvePoll = r;
        }),
      getPanels: () => ({ breakdown: null, hygiene: null, subagents: null }),
    });
    controller.bind();

    const p = controller.manualRefresh();
    expect(controller.isRefreshing()).toBe(true);
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(label.textContent).toBe("↻ Refreshing…");

    resolvePoll(true);
    await p;
    expect(controller.isRefreshing()).toBe(false);
    expect(btn.disabled).toBe(false);
    expect(btn.getAttribute("aria-busy")).toBe("false");
    expect(label.textContent).toBe("↻ Refresh");
  });
});
