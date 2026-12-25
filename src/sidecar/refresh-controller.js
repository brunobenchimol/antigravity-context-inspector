(function () {
  const AUTO_REFRESH_DELAY_MS = 30_000;
  const AUTO_REFRESH_STORAGE_KEY = "ag_ctx_auto_refresh";
  const TICK_INTERVAL_MS = 1000;

  function readStoredAutoEnabled(getStorage) {
    try {
      const storage = getStorage();
      if (!storage || typeof storage.getItem !== "function") return true;
      const raw = storage.getItem(AUTO_REFRESH_STORAGE_KEY);
      if (raw === null || raw === undefined) return true;
      const norm = String(raw).trim().toLowerCase();
      if (norm === "false" || norm === "0") return false;
      return true;
    } catch {
      return true;
    }
  }

  function writeStoredAutoEnabled(getStorage, enabled) {
    try {
      const storage = getStorage();
      if (!storage || typeof storage.setItem !== "function") return;
      storage.setItem(AUTO_REFRESH_STORAGE_KEY, enabled ? "true" : "false");
    } catch {
      // Best-effort persistence when localStorage is unavailable.
    }
  }

  function createRefreshController(options) {
    const opts = options || {};
    const getElement =
      typeof opts.getElementById === "function"
        ? opts.getElementById
        : (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);
    const getStorage =
      typeof opts.getStorage === "function"
        ? opts.getStorage
        : () => (typeof window !== "undefined" ? window.localStorage : null);
    const getVisibilityState =
      typeof opts.getVisibilityState === "function"
        ? opts.getVisibilityState
        : () =>
            typeof document !== "undefined" && document.visibilityState
              ? document.visibilityState
              : "visible";
    const addVisListener =
      typeof opts.addVisibilityListener === "function"
        ? opts.addVisibilityListener
        : (fn) => {
            if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
              document.addEventListener("visibilitychange", fn);
            }
          };
    const removeVisListener =
      typeof opts.removeVisibilityListener === "function"
        ? opts.removeVisibilityListener
        : (fn) => {
            if (
              typeof document !== "undefined" &&
              typeof document.removeEventListener === "function"
            ) {
              document.removeEventListener("visibilitychange", fn);
            }
          };
    const now = typeof opts.now === "function" ? opts.now : () => Date.now();
    const setTimerFn =
      typeof opts.setTimeout === "function" ? opts.setTimeout : (fn, ms) => window.setTimeout(fn, ms);
    const clearTimerFn =
      typeof opts.clearTimeout === "function"
        ? opts.clearTimeout
        : (id) => window.clearTimeout(id);
    const getActiveTab =
      typeof opts.getActiveTab === "function" ? opts.getActiveTab : () => "live";
    const isTtlLoading =
      typeof opts.isTtlLoading === "function" ? opts.isTtlLoading : () => false;
    const isMineLoading =
      typeof opts.isMineLoading === "function" ? opts.isMineLoading : () => false;
    const pollState =
      typeof opts.pollState === "function" ? opts.pollState : async () => false;
    const fetchTtlCurve =
      typeof opts.fetchTtlCurve === "function" ? opts.fetchTtlCurve : async () => {};
    const refreshMine =
      typeof opts.refreshMine === "function" ? opts.refreshMine : async () => {};
    const getPanels =
      typeof opts.getPanels === "function"
        ? opts.getPanels
        : () => ({ breakdown: null, hygiene: null, subagents: null });
    const getLastState =
      typeof opts.getLastState === "function" ? opts.getLastState : () => null;

    let autoEnabled = readStoredAutoEnabled(getStorage);
    let refreshing = false;
    let deadlineMs = null;
    let timerId = null;
    let bound = false;

    function getStaleInfo() {
      const tab = getActiveTab();
      const isTtl = tab === "ttl";
      const isMine = tab === "mine";
      if (isTtl || isMine) {
        return { isTtl, isMine, turnsStale: false, subStale: false, isStale: false };
      }
      const panels = getPanels() || {};
      const turnsStale = Boolean(
        (panels.breakdown && panels.breakdown.isStale()) ||
          (panels.hygiene && panels.hygiene.isStale()),
      );
      const subStale = Boolean(panels.subagents && panels.subagents.isStale());
      return { isTtl: false, isMine: false, turnsStale, subStale, isStale: turnsStale || subStale };
    }

    function isEligible() {
      if (!autoEnabled || refreshing) return false;
      const tab = getActiveTab();
      if (tab !== "live" && tab !== "turns") return false;
      if (getVisibilityState() !== "visible") return false;
      return getStaleInfo().isStale;
    }

    function cancelTimer() {
      if (timerId !== null) {
        clearTimerFn(timerId);
        timerId = null;
      }
      deadlineMs = null;
    }

    function getRemainingSeconds() {
      if (deadlineMs === null) return null;
      const remMs = deadlineMs - now();
      if (remMs <= 0) return 0;
      return Math.max(1, Math.ceil(remMs / 1000));
    }

    function syncAutoToggle() {
      const toggle = getElement("autoRefreshToggle");
      if (!toggle) return;
      toggle.setAttribute("aria-pressed", autoEnabled ? "true" : "false");
      if (toggle.classList) toggle.classList.toggle("is-on", autoEnabled);
      toggle.title = "Auto-refresh open panels 30s after updates";
    }

    function syncRefreshButton() {
      const btn = getElement("globalRefreshBtn");
      const label = getElement("globalRefreshLabel");
      if (!btn) return;

      const info = getStaleInfo();
      const busy = refreshing || (info.isTtl && isTtlLoading()) || (info.isMine && isMineLoading());
      const remSec = getRemainingSeconds();
      const countingDown = !busy && info.isStale && autoEnabled && remSec !== null && remSec > 0;

      btn.disabled = busy;
      btn.setAttribute("aria-busy", busy ? "true" : "false");
      if (btn.classList) btn.classList.toggle("is-stale", info.isStale && !busy);

      if (busy) {
        if (label) label.textContent = "↻ Refreshing…";
        btn.title = info.isTtl
          ? "Refreshing TTL curve…"
          : info.isMine
            ? "Refreshing mine analysis…"
            : "Refreshing active view and open accordions…";
        return;
      }

      if (countingDown) {
        if (label) label.textContent = `↻ Refresh · ${remSec}s`;
        const prefix = info.turnsStale
          ? "New turns available"
          : "Subagent updates available";
        btn.title = `${prefix} — auto-refresh in ${remSec}s (click to refresh now)`;
        return;
      }

      if (info.isStale) {
        if (label) {
          label.textContent = info.turnsStale
            ? "↻ Refresh · New turns"
            : "↻ Refresh · Updates";
        }
        btn.title = info.turnsStale
          ? "New turns available — click to refresh active view and open accordions"
          : "Subagent updates available — click to refresh active view and open accordions";
        return;
      }

      if (label) label.textContent = "↻ Refresh";
      btn.title = "Refresh active view and open accordions";
    }

    function syncUi() {
      syncAutoToggle();
      syncRefreshButton();
    }

    function scheduleTick() {
      if (timerId !== null) {
        clearTimerFn(timerId);
        timerId = null;
      }
      if (deadlineMs === null) return;
      const remMs = Math.max(0, deadlineMs - now());
      timerId = setTimerFn(onTick, Math.min(TICK_INTERVAL_MS, remMs));
    }

    function onTick() {
      timerId = null;
      if (deadlineMs === null) {
        syncUi();
        return;
      }
      if (!isEligible()) {
        cancelTimer();
        syncUi();
        return;
      }
      const remMs = deadlineMs - now();
      if (remMs <= 0) {
        cancelTimer();
        void refreshAll({ force: false });
        return;
      }
      scheduleTick();
      syncUi();
    }

    function sync() {
      if (isEligible()) {
        // Strict throttle: keep existing deadlineMs if already armed.
        if (deadlineMs === null) {
          deadlineMs = now() + AUTO_REFRESH_DELAY_MS;
          scheduleTick();
        }
      } else {
        cancelTimer();
      }
      syncUi();
    }

    async function refreshAll(refreshOpts) {
      const force =
        refreshOpts && typeof refreshOpts.force === "boolean" ? refreshOpts.force : true;
      cancelTimer();
      if (refreshing) {
        syncUi();
        return;
      }
      const tab = getActiveTab();
      if (tab === "ttl") {
        if (isTtlLoading()) {
          syncUi();
          return;
        }
        refreshing = true;
        syncUi();
        try {
          await fetchTtlCurve(force);
        } finally {
          refreshing = false;
          sync();
        }
        return;
      }
      if (tab === "mine") {
        if (isMineLoading()) {
          syncUi();
          return;
        }
        refreshing = true;
        syncUi();
        try {
          await refreshMine(force);
        } finally {
          refreshing = false;
          sync();
        }
        return;
      }

      refreshing = true;
      syncUi();
      try {
        const panels = getPanels() || {};
        const tasks = [pollState()];
        const refreshSub = Boolean(panels.subagents && panels.subagents.isOpen());
        if (refreshSub) tasks.push(panels.subagents.refresh(force));
        if (panels.breakdown && panels.breakdown.isOpen()) tasks.push(panels.breakdown.refresh(force));
        if (panels.hygiene && panels.hygiene.isOpen()) tasks.push(panels.hygiene.refresh(force));
        const results = await Promise.allSettled(tasks);
        const latestState = getLastState();
        if (
          refreshSub &&
          results[0] &&
          results[0].status === "fulfilled" &&
          results[0].value &&
          results[1] &&
          results[1].status === "fulfilled" &&
          results[1].value &&
          latestState
        ) {
          panels.subagents.markRootSynced(
            latestState.rootSignature || "",
            Number(latestState.rootSubagentCount || 0),
          );
        }
      } finally {
        refreshing = false;
        sync();
      }
    }

    function setAutoEnabled(enabled) {
      autoEnabled = Boolean(enabled);
      writeStoredAutoEnabled(getStorage, autoEnabled);
      sync();
    }

    function toggleAuto() {
      setAutoEnabled(!autoEnabled);
    }

    function onVisibilityChange() {
      sync();
    }

    function handleRefreshClick() {
      return refreshAll({ force: true });
    }

    function bind() {
      if (bound) return;
      bound = true;
      const btn = getElement("globalRefreshBtn");
      const toggle = getElement("autoRefreshToggle");
      if (btn && typeof btn.addEventListener === "function") {
        btn.addEventListener("click", handleRefreshClick);
      }
      if (toggle && typeof toggle.addEventListener === "function") {
        toggle.addEventListener("click", toggleAuto);
      }
      addVisListener(onVisibilityChange);
      sync();
    }

    function destroy() {
      cancelTimer();
      if (!bound) return;
      bound = false;
      const btn = getElement("globalRefreshBtn");
      const toggle = getElement("autoRefreshToggle");
      if (btn && typeof btn.removeEventListener === "function") {
        btn.removeEventListener("click", handleRefreshClick);
      }
      if (toggle && typeof toggle.removeEventListener === "function") {
        toggle.removeEventListener("click", toggleAuto);
      }
      removeVisListener(onVisibilityChange);
    }

    return {
      bind,
      destroy,
      sync,
      onStaleChange: sync,
      onVisibilityChange,
      refreshAll,
      manualRefresh: () => refreshAll({ force: true }),
      toggleAuto,
      setAutoEnabled,
      isAutoEnabled: () => autoEnabled,
      isRefreshing: () => refreshing,
      isTimerArmed: () => deadlineMs !== null,
      getDeadlineMs: () => deadlineMs,
      getRemainingSeconds,
    };
  }

  window.RefreshController = {
    AUTO_REFRESH_DELAY_MS,
    AUTO_REFRESH_STORAGE_KEY,
    create: createRefreshController,
  };
})();
