(function () {
  let ctx = null;
  let activeSessionId = "";
  let activeSessionTurnCount = 0;
  let loadedConversationId = "";
  let loadedTurnCount = 0;
  let loadedData = null;
  let loading = false;
  let stale = false;
  let errorMsg = "";
  let requestSeq = 0;
  let inFlightTargetId = "";

  const byId = (id) => document.getElementById(id);

  function compactPath(rawPath) {
    const normalized = String(rawPath || "").replace(/\\/g, "/");
    const parts = normalized.split("/").filter(Boolean);
    if (parts.length > 2) return `.../${parts.slice(-2).join("/")}`;
    return normalized || "-";
  }

  function severityClass(sev) {
    if (sev === "HIGH") return "b-high";
    if (sev === "WARN") return "b-warn";
    return "b-ok";
  }

  function syncNotice() {
    if (ctx && typeof ctx.onStaleChange === "function") ctx.onStaleChange();
  }

  function renderAlertsSection(alerts) {
    const items = (alerts || []).map((a) => {
      const tip = `${a.code}: ${a.message}`;
      return `<div class="hyg-alert" title="${ctx.esc(tip)}">
        <span class="badge ${severityClass(a.severity)}">${ctx.esc(a.severity)}</span>
        <span class="hyg-alert-msg">${ctx.esc(a.message)}</span>
      </div>`;
    });
    return `<div class="bd-sec">
      <div class="bd-sec-hdr"><span>1. Hygiene Badges</span><span class="muted">${items.length}</span></div>
      <div class="hyg-alerts">${items.join("") || '<div class="muted">No alerts</div>'}</div>
    </div>`;
  }

  function renderIdentitySection(id) {
    const bitHex = `0x${Number(id.bitmask || 0).toString(16)}`;
    return `<div class="bd-sec">
      <div class="bd-sec-hdr">
        <span>2. Identity &amp; Prefix</span>
        <span class="badge b-neutral mono" title="${ctx.esc(`Bitmask ${bitHex}`)}">${ctx.esc(id.profile)}</span>
      </div>
      <div class="hyg-kv-grid">
        <div class="hyg-kv" title="${ctx.esc(`Baseline source: ${id.baselineSource}`)}">
          <span class="muted">T0 Fresh vs Baseline</span>
          <span class="mono">${ctx.fmt(id.t0Fresh)} / ${ctx.fmt(id.baselineT0)}</span>
        </div>
        <div class="hyg-kv">
          <span class="muted">MCP Calls</span>
          <span class="mono">${ctx.fmt(id.mcpCalls)}</span>
        </div>
        <div class="hyg-kv" title="${ctx.esc(`Idle T0 Fresh: ${ctx.fmt(id.idleT0FreshEst)} | Idle T0 Cache: ${ctx.fmt(id.idleT0CacheEst)}`)}">
          <span class="muted">Idle T0 Est. (Fresh / Cache)</span>
          <span class="mono">${ctx.fmtK(id.idleT0FreshEst)} / ${ctx.fmtK(id.idleT0CacheEst)}</span>
        </div>
      </div>
    </div>`;
  }

  function renderStep0Section(s0) {
    const subText = s0.usedSubagent
      ? `Subagent: Yes (${s0.subagentCount}, Δ ${ctx.fmtK(s0.subagentDelta)})`
      : "Subagent: No";
    const probeCls = s0.implicitProbeT1T3 ? "bd-dup-hi" : "";
    const probeText = s0.implicitProbeT1T3 ? "Implicit Probe: Detected" : "Implicit Probe: None";
    const files = (s0.topEarlyReads || []).slice(0, 5);
    const fileRows = files.map((f) => {
      const tip = `${f.path} | ${f.reads} read(s) | Δ +${ctx.fmt(f.deltaTokens)} | AUC ${ctx.fmt(f.auc)}`;
      return `<div class="bd-row" title="${ctx.esc(tip)}">
        <span class="mono title-trunc">${ctx.esc(compactPath(f.path))}</span>
        <span class="mono" style="flex-shrink:0;">${f.reads}x · AUC ${ctx.fmtK(f.auc)}</span>
      </div>`;
    });
    return `<div class="bd-sec">
      <div class="bd-sec-hdr">
        <span>3. Step 0 (T1–T3)</span>
        <span class="mono" title="${ctx.esc(`Early Read AUC: ${ctx.fmt(s0.earlyReadAuc)}`)}">Early AUC: ${ctx.fmtK(s0.earlyReadAuc)}</span>
      </div>
      <div class="bd-row">
        <span class="muted">${ctx.esc(subText)}</span>
        <span class="${probeCls}">${ctx.esc(probeText)}</span>
      </div>
      ${fileRows.join("") || '<div class="muted">No early non-transient reads in T1–T3</div>'}
    </div>`;
  }

  function renderCommandsAndWritesSection(cmd, wc, aw) {
    const topCmds = (cmd.topCommands || []).slice(0, 5);
    const cmdRows = topCmds.map((c) => {
      const errCls = c.errors > 0 ? "bd-dup-hi" : "muted";
      const tip = `${c.bucket} | ${c.calls} calls | ${c.errors} errors (${ctx.fmtPct(c.errorRate)}) | Δ +${ctx.fmt(c.deltaTokens)} | AUC ${ctx.fmt(c.auc)}`;
      return `<tr>
        <td class="mono" title="${ctx.esc(tip)}">${ctx.esc(c.bucket)}</td>
        <td class="r">${ctx.fmt(c.calls)}</td>
        <td class="r ${errCls}">${ctx.fmt(c.errors)}</td>
        <td class="r">${ctx.fmtK(c.auc)}</td>
      </tr>`;
    });

    const chains = (cmd.topChains || []).slice(0, 4);
    const chainHtml = chains
      .map((ch) => `<div class="bd-row" title="${ctx.esc(`${ch.chain} (${ch.kind}, ${ch.occurrences}x)`)}">
        <span class="mono title-trunc">${ctx.esc(ch.chain)}</span>
        <span class="mono muted" style="flex-shrink:0;">${ch.occurrences}x</span>
      </div>`)
      .join("");

    const edits = (wc.topEditedFiles || []).slice(0, 5);
    const editRows = edits.map((f) => {
      const totalCalls = f.editCalls + f.writeCalls;
      const errCls = f.errors > 0 ? "bd-dup-hi" : "muted";
      const tip = `${f.path} | Edits: ${f.editCalls}, Writes: ${f.writeCalls}, Errors: ${f.errors} | Δ +${ctx.fmt(f.deltaTokens)} | AUC ${ctx.fmt(f.auc)}`;
      return `<tr>
        <td class="mono" title="${ctx.esc(tip)}">${ctx.esc(compactPath(f.path))}</td>
        <td class="r">${ctx.fmt(totalCalls)}</td>
        <td class="r ${errCls}">${ctx.fmt(f.errors)}</td>
        <td class="r">${ctx.fmtK(f.auc)}</td>
      </tr>`;
    });

    const topDup = (aw.topDuplicateFiles || [])[0];
    const dupCls = aw.duplicateReadsTokens > 0 ? "bd-dup-hi" : "";
    const topDupLine = topDup
      ? `<div class="bd-row" title="${ctx.esc(`${topDup.path} | ${topDup.reads} reads (${topDup.duplicateReads} duplicate) | ~${ctx.fmt(topDup.duplicateTokens)} tokens`)}">
          <span class="muted">Top duplicate</span>
          <span class="mono ${dupCls} title-trunc">${ctx.esc(compactPath(topDup.path))} (${topDup.reads}x · ~${ctx.fmtK(topDup.duplicateTokens)})</span>
        </div>`
      : "";

    return `<div class="bd-sec">
      <div class="bd-sec-hdr">
        <span>4. Commands &amp; Writes</span>
        <span class="row" style="gap:6px;">
          <span class="mono" title="${ctx.esc(`${cmd.inlineScriptCalls} inline script call(s) out of ${cmd.totalCommandCalls}`)}">Inline: ${Number(cmd.inlineScriptSharePct || 0).toFixed(1)}%</span>
          <button type="button" class="bd-btn mine-link-btn" data-hyg-mine-drilldown="1" title="Open Mine tab for this session with Inline Scripts breakdown expanded">Drilldown in Mine →</button>
        </span>
      </div>
      ${topCmds.length > 0 ? `<table>
        <colgroup><col style="width:auto;" /><col style="width:42px;" /><col style="width:42px;" /><col style="width:58px;" /></colgroup>
        <thead><tr><th>Command Bucket</th><th class="r">Calls</th><th class="r">Err</th><th class="r">AUC</th></tr></thead>
        <tbody class="mono">${cmdRows.join("")}</tbody>
      </table>` : '<div class="muted">No run_command calls recorded</div>'}
      ${chainHtml ? `<div class="hyg-subhdr muted">Top Chains</div>${chainHtml}` : ""}
      <div class="hyg-subhdr row between">
        <span class="muted">Top Edited Files (Churn)</span>
        <span class="mono ${wc.writeFileErrors > 0 ? "bd-dup-hi" : "muted"}">write_file err: ${ctx.fmt(wc.writeFileErrors)}</span>
      </div>
      ${edits.length > 0 ? `<table>
        <colgroup><col style="width:auto;" /><col style="width:44px;" /><col style="width:42px;" /><col style="width:58px;" /></colgroup>
        <thead><tr><th>File</th><th class="r">Churn</th><th class="r">Err</th><th class="r">AUC</th></tr></thead>
        <tbody class="mono">${editRows.join("")}</tbody>
      </table>` : '<div class="muted">No non-transient file writes</div>'}
      <div class="hyg-subhdr muted">Active Window File Reads (${ctx.esc(aw.mode)})</div>
      <div class="bd-row" style="flex-wrap:wrap;gap:4px 10px;">
        <span>Unique: <span class="mono">${ctx.fmt(aw.uniqueReadsCount)} · ${ctx.fmtK(aw.uniqueReadsTokens)} (${ctx.fmtPct(aw.uniqueShareOfContext)})</span></span>
        ${aw.paginatedReadsCount > 0 || aw.paginatedReadsTokens > 0 ? `<span>Paginated: <span class="mono">${ctx.fmt(aw.paginatedReadsCount)} · ${ctx.fmtK(aw.paginatedReadsTokens)} (${ctx.fmtPct(aw.paginatedShareOfContext)})</span></span>` : ""}
        <span class="${dupCls}">Dup: <span class="mono">${ctx.fmt(aw.duplicateReadsCount)} · ${ctx.fmtK(aw.duplicateReadsTokens)} (${Number(aw.duplicateSharePct || 0).toFixed(1)}%)</span></span>
      </div>
      ${topDupLine}
    </div>`;
  }

  function renderFooter(data) {
    const mode = data.report && data.report.activeWindow ? data.report.activeWindow.mode : "snapshot";
    const timeLabel = data.computedAtMs ? new Date(data.computedAtMs).toLocaleTimeString() : "-";
    const cacheTag = data.cached ? " · cached" : "";
    return `<div class="bd-foot">
      <span class="mono title-trunc" title="${ctx.esc(`Signature: ${data.signature || "-"} | Turns: ${data.turnCount || 0}`)}">Mode: ${ctx.esc(mode)} · ${ctx.esc(timeLabel)}${cacheTag}</span>
    </div>`;
  }

  function renderBody() {
    const body = byId("sessionHygieneBody");
    if (!body) return;
    syncNotice();

    if (loading && !loadedData) {
      body.innerHTML = '<div class="muted">Computing session hygiene via WAL snapshot...</div>';
      return;
    }
    if (errorMsg && !loadedData) {
      body.innerHTML = `<div class="bd-foot">
        <span class="muted title-trunc" title="${ctx.esc(errorMsg)}">${ctx.esc(errorMsg)}</span>
        <button type="button" class="bd-btn" data-hyg-retry="1">Retry</button>
      </div>`;
      return;
    }
    const r = loadedData && loadedData.report;
    if (!r) {
      body.innerHTML = '<div class="muted">Expand to compute session hygiene diagnostics.</div>';
      return;
    }

    body.innerHTML = [
      renderAlertsSection(r.alerts),
      renderIdentitySection(r.identity),
      renderStep0Section(r.step0),
      renderCommandsAndWritesSection(r.commands, r.writeChurn, r.activeWindow),
      renderFooter(loadedData),
    ].join("");
  }

  async function fetchHygiene(forceRefresh) {
    if (!ctx || !activeSessionId || (loading && inFlightTargetId === activeSessionId)) return false;
    const targetId = activeSessionId;
    const seq = ++requestSeq;
    loading = true;
    inFlightTargetId = targetId;
    errorMsg = "";
    renderBody();
    try {
      const fetcher = ctx.getFetcher();
      const res = await fetcher("/api/session-hygiene", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: targetId,
          forceRefresh: Boolean(forceRefresh),
        }),
      });
      const json = await res.json();
      if (seq !== requestSeq || targetId !== activeSessionId) return false;
      if (json && json.report) {
        loadedData = json;
        loadedConversationId = json.report.conversationId || targetId;
        loadedTurnCount = Number(json.turnCount || activeSessionTurnCount || 0);
        stale = activeSessionTurnCount > loadedTurnCount;
        return true;
      } else {
        loadedData = null;
        errorMsg = (json && json.error) || "Session hygiene unavailable";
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
    const details = byId("sessionHygieneDetails");
    if (details && details.open) details.open = false;
    syncNotice();
  }

  function bind() {
    const details = byId("sessionHygieneDetails");
    const body = byId("sessionHygieneBody");
    if (details) {
      details.addEventListener("toggle", () => {
        if (!details.open) {
          syncNotice();
          return;
        }
        if (!loadedData || loadedConversationId !== activeSessionId || stale) {
          fetchHygiene(stale);
        } else {
          syncNotice();
          renderBody();
        }
      });
    }
    if (body) {
      body.addEventListener("click", (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (!target) return;
        if (target.closest("[data-hyg-retry]")) {
          fetchHygiene(true);
          return;
        }
        if (target.closest("[data-hyg-mine-drilldown]") && ctx && typeof ctx.onDrilldownInMine === "function") {
          ctx.onDrilldownInMine(activeSessionId);
        }
      });
    }
  }

  function onSessionState(session, opts) {
    const nextId = session && session.conversationId ? session.conversationId : "";
    const nextTurns = session ? Number(session.turnCount || 0) : 0;
    const preserveOpen = Boolean(opts && opts.preserveOpen);

    if (nextId !== activeSessionId) {
      activeSessionId = nextId;
      activeSessionTurnCount = nextTurns;
      if (preserveOpen) {
        clearLoadedState();
        syncNotice();
        const details = byId("sessionHygieneDetails");
        if (details && details.open && nextId) {
          fetchHygiene(false);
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
      const details = byId("sessionHygieneDetails");
      if (details && details.open) {
        stale = true;
        syncNotice();
      } else {
        loadedData = null;
        stale = false;
      }
    }
  }

  window.SessionHygieneUI = {
    init(helpers) {
      ctx = helpers;
    },
    bind,
    collapse,
    onSessionState,
    isOpen() {
      const details = byId("sessionHygieneDetails");
      return Boolean(details && details.open && activeSessionId);
    },
    isStale() {
      const details = byId("sessionHygieneDetails");
      return Boolean(details && details.open && stale && !loading);
    },
    refresh(forceRefresh) {
      return fetchHygiene(forceRefresh);
    },
  };
})();
