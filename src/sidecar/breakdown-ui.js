(function () {
  const CATEGORY_COLORS = {
    "File Reads (Unique)": "var(--ci-cat-reads)",
    "File Reads (Duplicate)": "var(--ci-cat-dup)",
    "File Writes / Edits": "var(--ci-cat-writes)",
    "Command Outputs": "var(--ci-cat-cmd)",
    "MCP & Other Tools": "var(--ci-cat-mcp)",
    "Conversation & Summary": "var(--ci-cat-conv)",
    "Protocol & Signatures": "var(--ci-cat-proto)",
    "Residual / Unattributed": "var(--ci-cat-proto)",
  };

  const FIXED_COLORS = {
    "tools": "var(--ci-fix-tools)",
    "system prompt": "var(--ci-fix-system)",
    "skills": "var(--ci-fix-skills)",
    "rules": "var(--ci-fix-rules)",
    "subagents": "var(--ci-fix-subagents)",
    "plugins": "var(--ci-fix-plugins)",
    "mcp tools": "var(--ci-fix-mcp)",
  };

  const DEFAULT_CONTEXT_LIMIT = Number(window.__DEFAULT_CONTEXT_LIMIT__) || 1_000_000;

  let ctx = null;
  let activeSessionId = "";
  let activeSessionTurnCount = 0;
  let activeContextLimit = DEFAULT_CONTEXT_LIMIT;
  let loadedConversationId = "";
  let loadedTurnCount = 0;
  let loadedData = null;
  let loading = false;
  let stale = false;
  let errorMsg = "";
  let requestSeq = 0;
  let inFlightTargetId = "";

  const byId = (id) => document.getElementById(id);

  function fixedCategoryColor(name) {
    const key = String(name || "").trim().toLowerCase();
    return FIXED_COLORS[key] || "var(--ci-fix-default)";
  }

  function compactPath(rawPath) {
    const normalized = String(rawPath || "").replace(/\\/g, "/");
    const parts = normalized.split("/").filter(Boolean);
    if (parts.length > 2) return `.../${parts.slice(-2).join("/")}`;
    return normalized || "-";
  }

  function categoryColor(name) {
    return CATEGORY_COLORS[name] || "var(--ci-cat-proto)";
  }

  function renderBreakdownRow(opts) {
    const cls = opts.rowClass ? ` ${opts.rowClass}` : "";
    return `<div class="bd-row${cls}" title="${ctx.esc(opts.tip)}">
      <span class="bd-cat title-trunc"><span class="bd-dot" style="background:${opts.color};"></span><span class="title-trunc">${ctx.esc(opts.label)}</span></span>
      <span class="mono" style="flex-shrink:0;">${ctx.fmtK(opts.tokens)} (${ctx.fmtPct(opts.share)})</span>
    </div>`;
  }

  function syncNotice() {
    const notice = byId("ctxBreakdownNotice");
    const details = byId("ctxBreakdownDetails");
    if (!notice || !details) return;
    notice.classList.toggle("hidden", !(details.open && stale && !loading));
  }

  function renderStackedBar(b, cap) {
    const segments = [];
    if (b.fixedOverheadTotal > 0) {
      const pct = Math.max(0, (b.fixedOverheadTotal / cap) * 100);
      const share = b.currentContextTokens > 0 ? b.fixedOverheadTotal / b.currentContextTokens : 0;
      segments.push(
        `<div class="bd-seg" style="width:${pct.toFixed(2)}%;background:var(--ci-cat-fixed);" title="${ctx.esc(`Fixed Overhead: ${ctx.fmt(b.fixedOverheadTotal)} (${ctx.fmtPct(share)})`)}"></div>`,
      );
    }
    for (const d of b.dynamicCategories || []) {
      if (d.tokens <= 0) continue;
      const pct = Math.max(0, (d.tokens / cap) * 100);
      segments.push(
        `<div class="bd-seg" style="width:${pct.toFixed(2)}%;background:${categoryColor(d.category)};" title="${ctx.esc(`${d.category}: ${ctx.fmt(d.tokens)} (${ctx.fmtPct(d.shareOfContext)})`)}"></div>`,
      );
    }
    const freeTokens = Math.max(0, cap - b.currentContextTokens);
    return `<div class="bd-bar" title="${ctx.esc(`Used: ${ctx.fmt(b.currentContextTokens)} | Free: ${ctx.fmt(freeTokens)} / ${ctx.fmt(cap)}`)}">${segments.join("")}</div>`;
  }

  function renderFixedSection(b) {
    const fixedShare = b.currentContextTokens > 0 ? b.fixedOverheadTotal / b.currentContextTokens : 0;
    const rows = (b.fixedOverhead || []).map((f) => {
      const share =
        typeof f.shareOfContext === "number"
          ? f.shareOfContext
          : b.currentContextTokens > 0
            ? f.tokens / b.currentContextTokens
            : 0;
      return renderBreakdownRow({
        label: f.name,
        color: fixedCategoryColor(f.name),
        tokens: f.tokens,
        share,
        tip: `${f.name}: ${ctx.fmt(f.tokens)} tokens (${f.itemsCount} items)`,
      });
    });
    return `<div class="bd-sec">
      <div class="bd-sec-hdr">
        <span>1. Fixed Overhead</span>
        <span class="mono" title="${ctx.esc(`${ctx.fmt(b.fixedOverheadTotal)} tokens`)}">${ctx.fmtK(b.fixedOverheadTotal)} (${ctx.fmtPct(fixedShare)})</span>
      </div>
      ${rows.join("") || '<div class="muted">Not present in snapshot</div>'}
    </div>`;
  }

  function renderDynamicSection(b) {
    const dynShare = b.currentContextTokens > 0 ? b.dynamicTotal / b.currentContextTokens : 0;
    const rows = (b.dynamicCategories || []).map((d) => {
      const isDup = d.category === "File Reads (Duplicate)" && d.tokens > 0;
      const isTail =
        d.category === "Protocol & Signatures" || d.category === "Residual / Unattributed";
      return renderBreakdownRow({
        label: d.category,
        color: categoryColor(d.category),
        tokens: d.tokens,
        share: d.shareOfContext,
        tip: `${d.category}: ${ctx.fmt(d.tokens)} tokens (${d.count} blocks)`,
        rowClass: isDup ? "bd-dup-hi" : isTail ? "muted" : "",
      });
    });
    return `<div class="bd-sec">
      <div class="bd-sec-hdr">
        <span>2. Dynamic Window (Largest First)</span>
        <span class="mono" title="${ctx.esc(`${ctx.fmt(b.dynamicTotal)} tokens`)}">${ctx.fmtK(b.dynamicTotal)} (${ctx.fmtPct(dynShare)})</span>
      </div>
      ${rows.join("") || '<div class="muted">No dynamic categories</div>'}
    </div>`;
  }

  function renderDuplicatesSection(b) {
    const dups = (b.topDuplicateFiles || []).slice(0, 5);
    if (dups.length === 0) return "";
    const rows = dups.map((d) => {
      const tip = `${d.path} | ${d.reads} reads (${d.duplicateReads} duplicate) | ~${ctx.fmt(d.duplicateTokens)} tokens`;
      return `<div class="bd-row" title="${ctx.esc(tip)}">
        <span class="mono title-trunc">${ctx.esc(compactPath(d.path))}</span>
        <span class="mono bd-dup-hi" style="flex-shrink:0;">${d.reads}x · ~${ctx.fmtK(d.duplicateTokens)}</span>
      </div>`;
    });
    return `<div class="bd-sec">
      <div class="bd-sec-hdr"><span>3. Top Duplicate Reads</span><span class="muted">${dups.length}</span></div>
      ${rows.join("")}
    </div>`;
  }

  function renderFooter(b) {
    const isSnap = b.source === "snapshot";
    const modeLabel = isSnap ? "snapshot" : "fallback";
    const turnTag = b.genIdx !== null && b.genIdx !== undefined ? `g${b.genIdx}` : "-";
    const modeTip = isSnap
      ? `Decoded from gen_metadata ${turnTag} (calibration ${Number(b.calibrationRatio || 1).toFixed(4)}x)`
      : `Snapshot pruned; reconstructed from tool steps (${turnTag})`;
    const hr = b.headroom;
    const hrText = hr
      ? hr.over200k
        ? `+${ctx.fmtK(Math.abs(hr.to200kTokens))} over 200k`
        : `${ctx.fmtK(hr.to200kTokens)} to 200k`
      : "";
    return `<div class="bd-foot">
      <span class="mono title-trunc" title="${ctx.esc(modeTip)}">Mode: ${modeLabel} (${turnTag})${hrText ? ` · ${hrText}` : ""}</span>
    </div>`;
  }

  function renderBody() {
    const body = byId("ctxBreakdownBody");
    if (!body) return;
    syncNotice();

    if (loading && !loadedData) {
      body.innerHTML = '<div class="muted">Computing breakdown via WAL snapshot...</div>';
      return;
    }
    if (errorMsg && !loadedData) {
      body.innerHTML = `<div class="bd-foot">
        <span class="muted title-trunc" title="${ctx.esc(errorMsg)}">${ctx.esc(errorMsg)}</span>
        <button type="button" class="bd-btn" data-bd-retry="1">Retry</button>
      </div>`;
      return;
    }
    const b = loadedData && loadedData.breakdown;
    if (!b) {
      body.innerHTML = '<div class="muted">Expand to analyze active context composition.</div>';
      return;
    }

    const cap = Math.max(
      (b.headroom && b.headroom.contextLimit) || activeContextLimit || DEFAULT_CONTEXT_LIMIT,
      b.currentContextTokens || 0,
      1,
    );
    body.innerHTML = [
      renderStackedBar(b, cap),
      renderFixedSection(b),
      renderDynamicSection(b),
      renderDuplicatesSection(b),
      renderFooter(b),
    ]
      .filter(Boolean)
      .join("");
  }

  async function fetchBreakdown(forceRefresh) {
    if (!ctx || !activeSessionId || (loading && inFlightTargetId === activeSessionId)) return false;
    const targetId = activeSessionId;
    const seq = ++requestSeq;
    loading = true;
    inFlightTargetId = targetId;
    errorMsg = "";
    renderBody();
    try {
      const fetcher = ctx.getFetcher();
      const res = await fetcher("/api/context-breakdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: targetId,
          forceRefresh: Boolean(forceRefresh),
        }),
      });
      const json = await res.json();
      if (seq !== requestSeq || targetId !== activeSessionId) return false;
      if (json && json.breakdown) {
        loadedData = json;
        loadedConversationId = json.breakdown.conversationId || targetId;
        loadedTurnCount = Number(json.turnCount || activeSessionTurnCount || 0);
        stale = activeSessionTurnCount > loadedTurnCount;
        return true;
      } else {
        loadedData = null;
        errorMsg = (json && json.error) || "Breakdown unavailable";
        return false;
      }
    } catch (err) {
      if (seq !== requestSeq || targetId !== activeSessionId) return false;
      errorMsg = err && err.message ? err.message : "Request failed";
      return false;
    } finally {
      if (seq === requestSeq) {
        loading = false;
        inFlightTargetId = "";
        renderBody();
      }
    }
  }

  function clearLoadedState() {
    requestSeq += 1;
    loading = false;
    inFlightTargetId = "";
    stale = false;
    errorMsg = "";
    loadedData = null;
    loadedConversationId = "";
    loadedTurnCount = 0;
  }

  function collapse() {
    clearLoadedState();
    const details = byId("ctxBreakdownDetails");
    if (details && details.open) details.open = false;
    syncNotice();
  }

  function bind() {
    const details = byId("ctxBreakdownDetails");
    const noticeBtn = byId("ctxBreakdownNoticeBtn");
    const body = byId("ctxBreakdownBody");
    if (details) {
      details.addEventListener("toggle", () => {
        if (!details.open) {
          syncNotice();
          return;
        }
        if (
          !loadedData ||
          loadedConversationId !== activeSessionId ||
          stale
        ) {
          fetchBreakdown(stale);
        } else {
          renderBody();
        }
      });
    }
    if (noticeBtn) {
      noticeBtn.addEventListener("click", () => {
        if (ctx && typeof ctx.onRefreshAll === "function") ctx.onRefreshAll();
        else fetchBreakdown(true);
      });
    }
    if (body) {
      body.addEventListener("click", (e) => {
        const btn = e.target instanceof Element ? e.target.closest("[data-bd-retry]") : null;
        if (btn) fetchBreakdown(true);
      });
    }
  }

  function onSessionState(session, contextLimit, opts) {
    const nextId = session && session.conversationId ? session.conversationId : "";
    const nextTurns = session ? Number(session.turnCount || 0) : 0;
    const preserveOpen = Boolean(opts && opts.preserveOpen);
    activeContextLimit = Number(contextLimit || DEFAULT_CONTEXT_LIMIT);

    if (nextId !== activeSessionId) {
      activeSessionId = nextId;
      activeSessionTurnCount = nextTurns;
      if (preserveOpen) {
        clearLoadedState();
        syncNotice();
        const details = byId("ctxBreakdownDetails");
        if (details && details.open && nextId) {
          fetchBreakdown(false);
        } else {
          renderBody();
        }
      } else {
        collapse();
      }
      return;
    }

    activeSessionTurnCount = nextTurns;
    if (!loadedData || loadedConversationId !== nextId) return;

    if (nextTurns > loadedTurnCount) {
      const details = byId("ctxBreakdownDetails");
      if (details && details.open) {
        stale = true;
        syncNotice();
      } else {
        loadedData = null;
        stale = false;
      }
    }
  }

  window.ContextBreakdownUI = {
    init(helpers) {
      ctx = helpers;
    },
    bind,
    collapse,
    onSessionState,
    isOpen() {
      const details = byId("ctxBreakdownDetails");
      return Boolean(details && details.open && activeSessionId);
    },
    refresh(forceRefresh) {
      return fetchBreakdown(forceRefresh);
    },
  };
})();
