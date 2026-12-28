(function () {
  let ctx = null;
  let scope = "current";
  let days = 5;
  let workspace = "";
  let withSubagents = false;
  let inlineExpanded = false;
  let currentSessionIdOverride = "";
  let loaded = false;
  let loading = false;
  let data = null;
  let errorMsg = "";
  let requestSeq = 0;
  let bound = false;

  const byId = (id) => document.getElementById(id);

  function sameSessionId(a, b) {
    const la = String(a || "").trim().toLowerCase();
    const lb = String(b || "").trim().toLowerCase();
    if (!la || !lb) return false;
    return la === lb || la.startsWith(lb) || lb.startsWith(la);
  }

  function resolveContextSessionId() {
    return ctx && typeof ctx.getActiveSessionId === "function" ? ctx.getActiveSessionId() || "" : "";
  }

  function resolveSessionId() {
    if (currentSessionIdOverride) return currentSessionIdOverride;
    return resolveContextSessionId();
  }

  function resolveSessionTitle() {
    const sid = resolveSessionId();
    if (data && data.scope === "current" && sameSessionId(data.sessionId, sid)) {
      return data.sessionTitle || "";
    }
    const ctxSid = resolveContextSessionId();
    if (sid && sameSessionId(ctxSid, sid) && ctx && typeof ctx.getActiveSessionTitle === "function") {
      return ctx.getActiveSessionTitle() || "";
    }
    return "";
  }

  function resolveSessionAgentName() {
    const sid = resolveSessionId();
    if (data && data.scope === "current" && sameSessionId(data.sessionId, sid)) {
      const scores = data.report && data.report.sessionScores;
      const match = Array.isArray(scores) ? scores.find((s) => sameSessionId(s.conversationId, sid)) : null;
      if (match && match.agentName) return match.agentName;
    }
    const ctxSid = resolveContextSessionId();
    if (sid && sameSessionId(ctxSid, sid) && ctx && typeof ctx.getActiveSessionAgentName === "function") {
      return ctx.getActiveSessionAgentName() || "";
    }
    return "";
  }

  function resolveSessionTaskTitle() {
    const sid = resolveSessionId();
    if (data && data.scope === "current" && sameSessionId(data.sessionId, sid)) {
      const scores = data.report && data.report.sessionScores;
      const match = Array.isArray(scores) ? scores.find((s) => sameSessionId(s.conversationId, sid)) : null;
      if (match && match.taskTitle) return match.taskTitle;
    }
    const ctxSid = resolveContextSessionId();
    if (sid && sameSessionId(ctxSid, sid) && ctx && typeof ctx.getActiveSessionTaskTitle === "function") {
      return ctx.getActiveSessionTaskTitle() || "";
    }
    return "";
  }

  function syncWorkspaceOptions(workspaces) {
    const sel = byId("mineWsFilter");
    if (!sel) return;
    const prev = workspace || "";
    sel.innerHTML = "";
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = "All Workspaces";
    sel.appendChild(allOpt);
    for (const item of workspaces || []) {
      const opt = document.createElement("option");
      opt.value = item;
      opt.title = item;
      const parts = String(item).split("/").filter(Boolean);
      opt.textContent =
        item.includes("/") && parts.length > 2 ? `.../${parts.slice(-2).join("/")}` : item;
      sel.appendChild(opt);
    }
    const stillValid = Array.from(sel.options).some((o) => o.value === prev);
    workspace = stillValid ? prev : "";
    sel.value = workspace;
  }

  function syncControls() {
    const scopeBar = byId("mineScopeBar");
    if (scopeBar) {
      for (const btn of scopeBar.querySelectorAll("button[data-mine-scope]")) {
        const btnScope = btn.getAttribute("data-mine-scope");
        const btnDays = Number(btn.getAttribute("data-mine-days") || 0);
        const isActive =
          (btnScope === "current" && scope === "current") ||
          (btnScope === "days" && scope === "days" && btnDays === days);
        btn.classList.toggle("active", isActive);
        btn.setAttribute("aria-pressed", isActive ? "true" : "false");
      }
    }

    const wsSel = byId("mineWsFilter");
    const curLabel = byId("mineCurrentLabel");
    const isCurrent = scope === "current";
    if (wsSel) wsSel.classList.toggle("hidden", isCurrent);
    if (curLabel) {
      curLabel.classList.toggle("hidden", !isCurrent);
      if (isCurrent) {
        const sid = resolveSessionId();
        const title = resolveSessionTitle();
        const agentName = resolveSessionAgentName();
        const taskTitle = resolveSessionTaskTitle();
        const render = window.MineRender;
        const cleanLabel = render && typeof render.cleanSessionLabel === "function"
          ? render.cleanSessionLabel(sid, title, agentName, taskTitle)
          : title;
        const text = render && typeof render.formatCurrentSessionPill === "function"
          ? render.formatCurrentSessionPill(sid, title, agentName, taskTitle)
          : sid ? `Session: ${sid.slice(0, 8)}${cleanLabel ? ` — ${cleanLabel}` : ""}` : "No active session";
        curLabel.textContent = text;
        curLabel.title = sid ? `${sid}${cleanLabel ? ` — ${cleanLabel}` : ""}` : text;
      }
    }

    const subBtn = byId("mineSubagentsToggle");
    if (subBtn) {
      subBtn.classList.toggle("is-on", withSubagents);
      subBtn.setAttribute("aria-pressed", withSubagents ? "true" : "false");
    }

    const runBtn = byId("mineRunBtn");
    if (runBtn) runBtn.disabled = loading;

    const meta = byId("mineMeta");
    if (meta) {
      if (loading) {
        meta.textContent = "Mining…";
        meta.title = "Scanning conversations via read-only WAL snapshots";
      } else if (data && data.report) {
        const sessCount = data.report.header ? data.report.header.validSessions : 0;
        const cacheTag = data.cached ? " · cached" : "";
        meta.textContent = `${sessCount} sess · ${data.elapsedMs} ms${cacheTag}`;
        meta.title = data.generatedAt ? `Generated at ${new Date(data.generatedAt).toLocaleTimeString()}` : "";
      } else if (errorMsg) {
        meta.textContent = "Error";
        meta.title = errorMsg;
      } else {
        meta.textContent = "Ready";
        meta.title = "";
      }
    }
  }

  function renderContent() {
    syncControls();
    const box = byId("mineContent");
    if (!box || !ctx) return;

    if (loading && !data) {
      box.innerHTML = '<div class="card muted">Mining conversation patterns via WAL snapshot…</div>';
      return;
    }
    if (errorMsg && !data) {
      box.innerHTML = `<div class="card row between">
        <span class="muted title-trunc" title="${ctx.esc(errorMsg)}">${ctx.esc(errorMsg)}</span>
        <button type="button" class="bd-btn" data-mine-retry="1">Retry</button>
      </div>`;
      return;
    }
    if (!data || !data.report) {
      box.innerHTML = '<div class="card muted">Open Mine or click Run Mine to analyze sessions.</div>';
      return;
    }
    if (window.MineRender) {
      box.innerHTML = window.MineRender.renderMineContent(data, { inlineExpanded }, ctx);
    }
  }

  function notifyLoadingChange() {
    if (ctx && typeof ctx.onLoadingChange === "function") ctx.onLoadingChange();
  }

  async function runMine(forceRefresh) {
    if (!ctx) return false;
    const targetSessionId = scope === "current" ? resolveSessionId() : "";
    if (scope === "current" && !targetSessionId) {
      data = null;
      errorMsg = "No active conversation selected for Current scope.";
      loading = false;
      renderContent();
      notifyLoadingChange();
      return false;
    }

    const seq = ++requestSeq;
    loading = true;
    errorMsg = "";
    renderContent();
    notifyLoadingChange();

    try {
      const fetcher = ctx.getFetcher();
      const res = await fetcher("/api/mine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scope,
          days,
          sessionId: scope === "current" ? targetSessionId : undefined,
          workspace: scope === "days" ? workspace : undefined,
          withSubagents,
          forceRefresh: Boolean(forceRefresh),
        }),
      });
      const json = await res.json();
      if (seq !== requestSeq) return false;
      loaded = true;
      if (json && json.report) {
        data = json;
        errorMsg = "";
        if (json.scope === "days" && Array.isArray(json.workspaces)) {
          syncWorkspaceOptions(json.workspaces);
        }
        return true;
      }
      data = null;
      errorMsg = (json && json.error) || "Failed to mine sessions";
      return false;
    } catch (err) {
      if (seq !== requestSeq) return false;
      data = null;
      errorMsg = err && err.message ? err.message : "Mine request failed";
      return false;
    } finally {
      if (seq === requestSeq) {
        loading = false;
        renderContent();
        notifyLoadingChange();
      }
    }
  }

  function bind() {
    if (bound) return;
    bound = true;

    const scopeBar = byId("mineScopeBar");
    if (scopeBar) {
      scopeBar.addEventListener("click", (e) => {
        const btn = e.target instanceof Element ? e.target.closest("button[data-mine-scope]") : null;
        if (!btn) return;
        const nextScope = btn.getAttribute("data-mine-scope") === "current" ? "current" : "days";
        const nextDays = Number(btn.getAttribute("data-mine-days") || days);
        if (nextScope === "current") {
          scope = "current";
          currentSessionIdOverride = "";
        } else {
          scope = "days";
          days = nextDays || 5;
          currentSessionIdOverride = "";
        }
        runMine(false);
      });
    }

    const wsSel = byId("mineWsFilter");
    if (wsSel) {
      wsSel.addEventListener("change", () => {
        workspace = wsSel.value || "";
        runMine(false);
      });
    }

    const subBtn = byId("mineSubagentsToggle");
    if (subBtn) {
      subBtn.addEventListener("click", () => {
        withSubagents = !withSubagents;
        runMine(false);
      });
    }

    const runBtn = byId("mineRunBtn");
    if (runBtn) {
      runBtn.addEventListener("click", () => {
        runMine(true);
      });
    }

    const content = byId("mineContent");
    if (content) {
      content.addEventListener("click", (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;

        if (target.closest("[data-mine-retry]")) {
          runMine(true);
          return;
        }
        if (target.closest("[data-mine-inline-toggle]")) {
          inlineExpanded = !inlineExpanded;
          renderContent();
          return;
        }
        const row = target.closest("tr[data-mine-session-id]");
        if (row && ctx && typeof ctx.onOpenSessionFromMine === "function") {
          const sid = row.getAttribute("data-mine-session-id") || "";
          if (sid) ctx.onOpenSessionFromMine(sid);
        }
      });
    }
  }

  window.MineUI = {
    init(helpers) {
      ctx = helpers;
    },
    bind,
    onTabActivated(opts) {
      const fromTab = opts && opts.fromTab ? opts.fromTab : "";
      const fromSessionTab = fromTab === "live" || fromTab === "turns";
      if (fromSessionTab) {
        currentSessionIdOverride = "";
        const activeSid = resolveContextSessionId();
        if (activeSid) {
          scope = "current";
          syncControls();
          runMine(false);
          return;
        }
        scope = "days";
        days = 5;
        syncControls();
        if (!loaded || !data || data.scope !== "days" || data.days !== 5) {
          if (!loading) runMine(false);
        } else {
          renderContent();
        }
        return;
      }
      if (fromTab === "ttl") {
        if (scope === "current") {
          const activeSid = resolveSessionId();
          if (!activeSid) {
            scope = "days";
            days = 5;
            syncControls();
            if (!loaded || !data || data.scope !== "days" || data.days !== 5) {
              if (!loading) runMine(false);
            } else {
              renderContent();
            }
            return;
          }
          if (!loaded || !data || data.scope !== "current" || !sameSessionId(data.sessionId, activeSid)) {
            syncControls();
            runMine(false);
            return;
          }
        } else if (!loaded && !loading) {
          syncControls();
          runMine(false);
          return;
        }
        syncControls();
        renderContent();
        return;
      }
      syncControls();
      if (!loaded && !loading) {
        runMine(false);
      } else {
        renderContent();
      }
    },
    openCurrentSession(sessionId, opts) {
      scope = "current";
      currentSessionIdOverride = sessionId || "";
      if (opts && opts.expandInlineScripts) inlineExpanded = true;
      return runMine(false);
    },
    refresh(forceRefresh) {
      return runMine(Boolean(forceRefresh));
    },
    isLoading() {
      return loading;
    },
    syncActiveSession() {
      if (scope === "current") syncControls();
    },
  };
})();
