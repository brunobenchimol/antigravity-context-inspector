(function () {
  "use strict";

  let ctx = null;
  let loaded = false;
  let loading = false;
  let data = null;
  let errorMsg = "";
  let requestSeq = 0;

  const byId = (id) => document.getElementById(id);

  function notifyLoading() {
    if (ctx && typeof ctx.onLoadingChange === "function") ctx.onLoadingChange();
  }

  function renderStratumRows(stratum) {
    if (!stratum || !stratum.buckets) return '<tr><td colspan="4" class="muted">No data</td></tr>';
    return stratum.buckets.map((b) => {
      const tag = b.lowSample ? `<span class="low-tag${b.transitions === 0 ? " zero" : ""}">[low sample]</span>` : "";
      const hit = b.transitions > 0 ? ctx.fmtPct(b.hitRate) : "-";
      const med = b.transitions > 0 ? ctx.fmtPct(b.medianRetention) : "-";
      const tip = `Range: ${b.rangeLabel} | Sessions: ${b.uniqueSessions} | Hits: ${b.hits} | Partial: ${b.partials} | Miss: ${b.misses}`;
      return `<tr title="${ctx.esc(tip)}"><td>${ctx.esc(b.bucket)}</td><td>${ctx.fmt(b.transitions)}${tag}</td><td class="r">${hit}</td><td class="r">${med}</td></tr>`;
    }).join("");
  }

  function syncFilterOptions(selectEl, items, allLabel) {
    if (!selectEl) return;
    const prev = selectEl.value || "ALL";
    selectEl.innerHTML = "";
    const allOpt = document.createElement("option");
    allOpt.value = "ALL";
    allOpt.textContent = allLabel;
    selectEl.appendChild(allOpt);
    for (const item of items || []) {
      const opt = document.createElement("option");
      opt.value = item;
      opt.title = item;
      const parts = item.split("/").filter(Boolean);
      opt.textContent = item.includes("/") && parts.length > 2 ? `.../${parts.slice(-2).join("/")}` : item;
      selectEl.appendChild(opt);
    }
    selectEl.value = Array.from(selectEl.options).some((o) => o.value === prev) ? prev : "ALL";
  }

  function render() {
    notifyLoading();
    const summaryEl = byId("ttlSummary");
    if (!summaryEl) return;
    if (loading) {
      summaryEl.textContent = "Scanning conversations via WAL snapshot...";
      return;
    }
    if (errorMsg) {
      summaryEl.textContent = `Error loading TTL curve: ${errorMsg}`;
      return;
    }
    if (!data || !data.report) return;
    const r = data.report;
    const ex = r.excludedCounts;
    const skippedText = data.skippedErrors > 0 ? ` | Skipped: ${data.skippedErrors}` : "";
    summaryEl.textContent = `Transitions: ${ctx.fmt(r.totalTransitions)} | Sessions: ${r.sessionsWithTransitions}/${r.scannedSessions}${skippedText} | ${new Date(data.computedAtMs).toLocaleTimeString()}`;
    summaryEl.title = `Excluded — Switch: ${ex.modelSwitch}, Model filter: ${ex.modelFilterMismatch}, <10k prefix: ${ex.belowMinPrevTokens}, Compaction/trunc: ${ex.compactionOrTruncation}, Invalid gap: ${ex.invalidGap}`;
    byId("ttlUnderMeta").textContent = `${ctx.fmt(r.under200k.totalTransitions)} trans · ${r.under200k.uniqueSessions} sess`;
    byId("ttlOverMeta").textContent = `${ctx.fmt(r.atOrAbove200k.totalTransitions)} trans · ${r.atOrAbove200k.uniqueSessions} sess`;
    byId("ttlUnderBody").innerHTML = renderStratumRows(r.under200k);
    byId("ttlOverBody").innerHTML = renderStratumRows(r.atOrAbove200k);
  }

  async function fetchCurve(forceRefresh) {
    if (loading) return;
    const seq = ++requestSeq;
    loading = true;
    errorMsg = "";
    render();
    try {
      const fetcher = ctx && typeof ctx.getFetcher === "function" ? ctx.getFetcher() : window.fetch;
      const modelFilter = byId("ttlModelFilter").value;
      const workspaceFilter = byId("ttlWsFilter").value;
      const res = await fetcher("/api/ttl-curve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          modelFilter: modelFilter && modelFilter !== "ALL" ? modelFilter : undefined,
          workspaceFilter: workspaceFilter && workspaceFilter !== "ALL" ? workspaceFilter : undefined,
          forceRefresh: Boolean(forceRefresh),
        }),
      });
      const json = await res.json();
      if (seq !== requestSeq) return;
      data = json;
      loaded = true;
      syncFilterOptions(byId("ttlModelFilter"), data.models, "All Models");
      syncFilterOptions(byId("ttlWsFilter"), data.workspaces, "All Workspaces");
    } catch (err) {
      if (seq !== requestSeq) return;
      errorMsg = err && err.message ? err.message : "request failed";
    } finally {
      if (seq === requestSeq) {
        loading = false;
        render();
      }
    }
  }

  window.TtlCurveUI = {
    init(helpers) {
      ctx = helpers;
    },
    bind() {
      const modelFilter = byId("ttlModelFilter");
      const wsFilter = byId("ttlWsFilter");
      if (modelFilter) modelFilter.addEventListener("change", () => fetchCurve(false));
      if (wsFilter) wsFilter.addEventListener("change", () => fetchCurve(false));
    },
    render,
    fetch: fetchCurve,
    onTabActivated() {
      if (!loaded && !loading) fetchCurve(false);
    },
    isLoading() {
      return loading;
    },
  };
})();
