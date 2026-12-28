(function () {
  let ctx = null;
  let rootId = "";
  let rootSubCount = 0;
  let rootSig = "";
  let activeId = "";
  let loadedRootId = "";
  let loadedSubCount = 0;
  let loadedRootSig = "";
  let loadedData = null;
  let loading = false;
  let stale = false;
  let errorMsg = "";
  let requestSeq = 0;
  let inFlightRootId = "";

  const byId = (id) => document.getElementById(id);

  function abbreviateModel(label) {
    if (!label) return "—";
    let s = String(label).trim();
    s = s.replace(/^Gemini\s+/i, "G");
    s = s.replace(/\s*\(High\)\s*$/i, " (H)");
    s = s.replace(/\s*\(Medium\)\s*$/i, " (M)");
    s = s.replace(/\s*\(Low\)\s*$/i, " (L)");
    s = s.replace(/\s+Lite$/i, "-L");
    return s;
  }

  function formatDuration(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const totalSec = Math.round(ms / 1000);
    if (totalSec < 60) return `${(ms / 1000).toFixed(1)}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}m${String(secs).padStart(2, "0")}s`;
  }

  function syncNotice() {
    if (ctx && typeof ctx.onStaleChange === "function") ctx.onStaleChange();
  }

  function renderRollup(r) {
    const errCls = r.combinedErrors > 0 ? "bd-dup-hi" : "";
    const chFresh = Number(r.childrenFreshInput || 0);
    const chCache = Number(r.childrenCacheRead || 0);
    const chOut = Number(r.childrenOutput || 0);
    const chThk = Number(r.childrenThinking || 0);
    const chRep = Number(r.childrenReply || 0);
    const combOut = Number(r.combinedOutput || 0);
    const combThk = Number(r.combinedThinking || 0);
    const combRep = Number(r.combinedReply || 0);
    const chThkPct = chOut > 0 ? Math.round((chThk / chOut) * 100) : 0;
    const combThkPct = combOut > 0 ? Math.round((combThk / combOut) * 100) : 0;
    const outSummaryText = chOut > 0
      ? `Sub Out: ${ctx.fmtK(chOut)} (${chThkPct}% thk)`
      : combOut > 0
        ? `Out: ${ctx.fmtK(combOut)} (${combThkPct}% thk)`
        : "Sub Out: 0";
    const outSummaryTip = `Children Output: ${ctx.fmt(chOut)} (Thinking: ${ctx.fmt(chThk)} · ${chThkPct}% | Reply: ${ctx.fmt(chRep)}) | Combined Output: ${ctx.fmt(combOut)} (Thinking: ${ctx.fmt(combThk)} · ${combThkPct}% | Reply: ${ctx.fmt(combRep)})`;
    return `<div class="sub-rollup">
      <div class="sub-rollup-grid">
        <div class="hyg-kv" title="${ctx.esc(`Parent Peak: ${ctx.fmt(r.parentPeakContextTokens)} tokens`)}">
          <span class="muted">Parent Peak</span>
          <span class="mono">${ctx.fmtK(r.parentPeakContextTokens)}</span>
        </div>
        <div class="hyg-kv" title="${ctx.esc(`Max Child Peak: ${ctx.fmt(r.maxChildPeakContextTokens)} tokens`)}">
          <span class="muted">Max Child Peak</span>
          <span class="mono">${ctx.fmtK(r.maxChildPeakContextTokens)}</span>
        </div>
        <div class="hyg-kv" title="${ctx.esc(`Subagents only — Fresh: ${ctx.fmt(chFresh)} | Cache: ${ctx.fmt(chCache)}`)}">
          <span class="muted">Subagents Fresh / Cache</span>
          <span class="mono">${ctx.fmtK(chFresh)} / ${ctx.fmtK(chCache)}</span>
        </div>
        <div class="hyg-kv" title="${ctx.esc(`Parent + Subagents — Fresh: ${ctx.fmt(r.combinedFreshInput)} | Cache: ${ctx.fmt(r.combinedCacheRead)}`)}">
          <span class="muted">Combined Fresh / Cache</span>
          <span class="mono">${ctx.fmtK(r.combinedFreshInput)} / ${ctx.fmtK(r.combinedCacheRead)}</span>
        </div>
      </div>
      <div class="bd-row">
        <span class="mono muted">MCP <span style="color:var(--ci-fg);">${r.combinedMcpCalls}</span> · Writes <span style="color:var(--ci-fg);">${r.combinedWriteCalls}</span> · Err <span class="${errCls}">${r.combinedErrors}</span></span>
        <span class="mono muted nowrap tip" title="${ctx.esc(outSummaryTip)}">${ctx.esc(outSummaryText)}</span>
      </div>
    </div>`;
  }

  function renderNodeRow(n) {
    const isSel = activeId && n.id === activeId;
    const isParent = n.role === "parent";
    const roleTag = n.agentName ? String(n.agentName).trim().replace(/^\[+|\]+$/g, "") : "";
    const rawTask = n.taskTitle ? String(n.taskTitle).trim() : "";
    const hasDistinctTask = Boolean(rawTask && (!roleTag || rawTask.toLowerCase() !== roleTag.toLowerCase()));
    const agentLabel = hasDistinctTask && roleTag
      ? `${rawTask} [${roleTag}]`
      : hasDistinctTask
        ? rawTask
        : roleTag
          ? `[${roleTag}]`
          : n.title;
    const abbrModel = abbreviateModel(n.primaryModel);
    const fullModelTip = n.primaryModel
      ? n.models && n.models.length > 1
        ? `${n.primaryModel} (all: ${n.models.join(", ")})`
        : n.primaryModel
      : n.statusNote || "0 turns / no model";
    const nOut = Number(n.totalOutput || 0);
    const nThk = Number(n.totalThinking || 0);
    const nRep = Number(n.totalReply || 0);
    const rowTip = `${n.id} | ${isParent ? "Parent" : agentLabel} | Model: ${n.primaryModel || "—"} | Turns: ${n.turns} | Peak: ${ctx.fmt(n.peakContextTokens)} | Fresh: ${ctx.fmt(n.totalFreshInput)} | Cache: ${ctx.fmt(n.totalCacheRead)} | Output: ${ctx.fmt(nOut)} (Thinking: ${ctx.fmt(nThk)} | Reply: ${ctx.fmt(nRep)}) | Duration: ${formatDuration(n.durationMs)}${n.statusNote ? ` | ${n.statusNote}` : ""}`;
    const errTip = n.statusNote || `${n.errorCount} error(s)`;

    const childLabelHtml = hasDistinctTask
      ? `<span class="sub-node-task">${ctx.esc(rawTask)}</span>${roleTag ? `<span class="sub-role-muted mono">[${ctx.esc(roleTag)}]</span>` : ""}`
      : `<span class="sub-node-task">${ctx.esc(agentLabel)}</span>`;
    const leftHtml = isParent
      ? `<span class="mono">${ctx.esc(n.shortId)}</span><span class="sub-tag sub-tag-parent">Parent</span><span class="muted title-trunc">${ctx.esc(n.title)}</span>`
      : `<span class="mono nowrap">↳ ${ctx.esc(n.shortId)} —</span>${childLabelHtml}`;

    const tags = [];
    if (n.errorCount > 0 || n.turns === 0) {
      tags.push(`<span class="sub-tag sub-tag-err" title="${ctx.esc(errTip)}">ERR</span>`);
    }
    if (n.mcpCalls > 0) {
      tags.push(`<span class="sub-tag sub-tag-mcp" title="${n.mcpCalls} MCP call(s)">MCP ${n.mcpCalls}</span>`);
    }
    if (n.writeCalls > 0) {
      tags.push(`<span class="sub-tag sub-tag-w" title="${n.writeCalls} file write/edit call(s)">W ${n.writeCalls}</span>`);
    }

    const peakStr = n.peakContextTokens > 0 ? ctx.fmtK(n.peakContextTokens) : "0";
    return `<div class="sub-node${isSel ? " selected" : ""}" role="button" tabindex="0" data-sub-id="${ctx.esc(n.id)}" title="${ctx.esc(rowTip)}">
      <div class="sub-node-left">${leftHtml}</div>
      <div class="sub-node-right">
        <span class="mono muted" title="${ctx.esc(fullModelTip)}">${ctx.esc(abbrModel)}</span>
        <span class="mono" title="Completed turns">${n.turns}t</span>
        <span class="mono" title="Peak context tokens">${peakStr}</span>
        <span class="mono muted" title="Execution duration">${ctx.esc(formatDuration(n.durationMs))}</span>
        ${tags.join("")}
      </div>
    </div>`;
  }

  function renderBody() {
    const body = byId("subagentBody");
    if (!body) return;
    syncNotice();

    if (loading && !loadedData) {
      body.innerHTML = '<div class="muted">Loading subagent tree via WAL snapshot...</div>';
      return;
    }
    if (errorMsg && !loadedData) {
      body.innerHTML = `<div class="bd-foot" style="border-top:0;padding-top:0;">
        <span class="muted title-trunc" title="${ctx.esc(errorMsg)}">${ctx.esc(errorMsg)}</span>
        <button type="button" class="bd-btn" data-sub-retry="1">Retry</button>
      </div>`;
      return;
    }
    const tree = loadedData && loadedData.tree;
    if (!tree) {
      body.innerHTML = '<div class="muted">Expand to load subagents &amp; rollup.</div>';
      return;
    }

    const rowsHtml = (tree.nodes || []).map(renderNodeRow).join("");
    const timeLabel = loadedData.computedAtMs
      ? new Date(loadedData.computedAtMs).toLocaleTimeString()
      : "-";
    const cacheTag = loadedData.cached ? " · cached" : "";

    body.innerHTML = `${renderRollup(tree.rollup)}
      <div class="sub-list">${rowsHtml || '<div class="muted">No subagents found.</div>'}</div>
      <div class="bd-foot">
        <span class="mono title-trunc" title="${ctx.esc(`Combined WAL signature: ${loadedData.signature || "-"}`)}">Updated ${ctx.esc(timeLabel)}${cacheTag}</span>
        <span class="mono muted">${tree.rollup.subagentCount} child(ren)</span>
      </div>`;
  }

  async function fetchTree(forceRefresh) {
    if (!ctx || !rootId || (loading && inFlightRootId === rootId)) return false;
    const targetRoot = rootId;
    const expectedSubCount = rootSubCount;
    const seq = ++requestSeq;
    loading = true;
    inFlightRootId = targetRoot;
    errorMsg = "";
    renderBody();
    try {
      const fetcher = ctx.getFetcher();
      const res = await fetcher("/api/subagent-tree", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          parentConversationId: targetRoot,
          forceRefresh: Boolean(forceRefresh),
        }),
      });
      const json = await res.json();
      if (seq !== requestSeq || targetRoot !== rootId) return false;
      if (json && json.tree) {
        loadedData = json;
        loadedRootId = json.tree.parentId || targetRoot;
        loadedSubCount = Number(
          (json.tree.rollup && json.tree.rollup.subagentCount) ?? expectedSubCount,
        );
        loadedRootSig = rootSig;
        stale =
          rootSubCount !== loadedSubCount ||
          Boolean(rootSig && loadedRootSig && rootSig !== loadedRootSig);
        return true;
      } else {
        loadedData = null;
        errorMsg = (json && json.error) || "Subagent tree unavailable";
        return false;
      }
    } catch (err) {
      if (seq !== requestSeq || targetRoot !== rootId) return false;
      errorMsg = err && err.message ? err.message : "Request failed";
      return false;
    } finally {
      if (seq === requestSeq) {
        loading = false;
        inFlightRootId = "";
        renderBody();
      }
    }
  }

  function collapse() {
    requestSeq += 1;
    loading = false;
    inFlightRootId = "";
    stale = false;
    errorMsg = "";
    loadedData = null;
    loadedRootId = "";
    loadedSubCount = 0;
    loadedRootSig = "";
    const details = byId("subagentDetails");
    if (details && details.open) details.open = false;
    syncNotice();
  }

  function bind() {
    const details = byId("subagentDetails");
    const body = byId("subagentBody");
    const focusWrap = byId("subagentFocusWrap");
    const parentBtn = byId("subagentParentBtn");

    if (details) {
      details.addEventListener("toggle", () => {
        if (rootSubCount <= 0 && details.open) {
          details.open = false;
          return;
        }
        if (!details.open) {
          syncNotice();
          return;
        }
        if (!loadedData || loadedRootId !== rootId || stale) {
          fetchTree(stale);
        } else {
          syncNotice();
          renderBody();
        }
      });
    }
    if (focusWrap) {
      focusWrap.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
    }
    if (parentBtn) {
      parentBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (ctx && typeof ctx.onSelectConversation === "function" && rootId) {
          ctx.onSelectConversation(rootId);
        }
      });
    }
    if (body) {
      body.addEventListener("click", (e) => {
        const retryBtn = e.target instanceof Element ? e.target.closest("[data-sub-retry]") : null;
        if (retryBtn) {
          fetchTree(true);
          return;
        }
        const row = e.target instanceof Element ? e.target.closest("[data-sub-id]") : null;
        if (!row) return;
        const nextId = row.getAttribute("data-sub-id") || "";
        if (nextId && ctx && typeof ctx.onSelectConversation === "function") {
          ctx.onSelectConversation(nextId);
        }
      });
      body.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        const row = e.target instanceof Element ? e.target.closest("[data-sub-id]") : null;
        if (!row) return;
        e.preventDefault();
        const nextId = row.getAttribute("data-sub-id") || "";
        if (nextId && ctx && typeof ctx.onSelectConversation === "function") {
          ctx.onSelectConversation(nextId);
        }
      });
    }
  }

  function onState(state, activeTab) {
    const bar = byId("subagentBar");
    const pill = byId("subagentPill");
    const label = byId("subagentSummaryLabel");
    const focusWrap = byId("subagentFocusWrap");
    const focusBadge = byId("subagentFocusBadge");
    if (!bar) return;

    const isStandalone = activeTab === "ttl" || activeTab === "mine";
    const nextRootId = (state && state.rootConversationId) || "";
    const nextSubCount = Number((state && state.rootSubagentCount) || 0);
    const nextRootSig = (state && state.rootSignature) || "";
    const parentId = (state && state.parentConversationId) || null;
    const agentName = (state && state.agentName) || null;
    const taskTitle = (state && state.taskTitle) || null;
    const focusedId =
      (state && state.session && state.session.conversationId) ||
      (parentId ? activeId : nextRootId);

    if (nextRootId !== rootId) {
      rootId = nextRootId;
      rootSubCount = nextSubCount;
      rootSig = nextRootSig;
      activeId = focusedId;
      collapse();
    } else {
      activeId = focusedId || activeId;
      const changed =
        nextSubCount !== loadedSubCount ||
        Boolean(nextRootSig && loadedRootSig && nextRootSig !== loadedRootSig);
      rootSubCount = nextSubCount;
      rootSig = nextRootSig;

      if (loadedData && loadedRootId === rootId) {
        if (changed) {
          const details = byId("subagentDetails");
          if (details && details.open) {
            stale = true;
            syncNotice();
          } else {
            loadedData = null;
            stale = false;
          }
        }
        const details = byId("subagentDetails");
        if (details && details.open) renderBody();
      }
    }

    const shouldShow = !isStandalone && (nextSubCount > 0 || Boolean(parentId));
    bar.classList.toggle("hidden", !shouldShow);
    if (!shouldShow) return;

    if (pill) pill.classList.toggle("hidden", nextSubCount <= 0);
    if (label) label.textContent = `Subagents (${nextSubCount})`;
    if (focusWrap && focusBadge) {
      const isChild = Boolean(parentId);
      focusWrap.classList.toggle("hidden", !isChild);
      if (isChild) {
        const shortFocus = (activeId || "").slice(0, 8);
        const roleClean = agentName ? String(agentName).trim().replace(/^\[+|\]+$/g, "") : "";
        const taskClean = taskTitle ? String(taskTitle).trim() : "";
        const hasTask = Boolean(taskClean && (!roleClean || taskClean.toLowerCase() !== roleClean.toLowerCase()));
        const badgeText = hasTask
          ? `↳ ${shortFocus} — ${taskClean}`
          : roleClean
            ? `↳ ${shortFocus} — [${roleClean}]`
            : `↳ ${shortFocus}`;
        const fullMeta = hasTask && roleClean ? `${taskClean} [${roleClean}]` : hasTask ? taskClean : roleClean;
        focusBadge.textContent = badgeText;
        focusBadge.title = `Focused subagent ${activeId || ""}${fullMeta ? ` — ${fullMeta}` : ""}`;
      }
    }
  }

  window.SubagentTreeUI = {
    init(helpers) {
      ctx = helpers;
    },
    bind,
    collapse,
    onState,
    isOpen() {
      const details = byId("subagentDetails");
      return Boolean(details && details.open && rootId && rootSubCount > 0);
    },
    isStale() {
      const details = byId("subagentDetails");
      return Boolean(details && details.open && stale && !loading);
    },
    refresh(forceRefresh) {
      return fetchTree(forceRefresh);
    },
    markRootSynced(sig, subCount) {
      if (!loadedData || loadedRootId !== rootId || loading) return;
      if (sig) loadedRootSig = sig;
      if (Number.isFinite(subCount)) loadedSubCount = subCount;
      stale =
        rootSubCount !== loadedSubCount ||
        Boolean(rootSig && loadedRootSig && rootSig !== loadedRootSig);
      syncNotice();
    },
  };
})();
