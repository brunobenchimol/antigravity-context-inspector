const fmt = (n) => Number(n || 0).toLocaleString("en-US");
const fmtK = (n) => {
  const v = Number(n || 0);
  if (Math.abs(v) >= 1_000_000) return (v / 1_000_000).toFixed(2) + "M";
  if (Math.abs(v) >= 1_000) return (v / 1_000).toFixed(1) + "k";
  return String(v);
};
const fmtPct = (r) => (Number(r || 0) * 100).toFixed(1) + "%";
const ESC_MAP = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s || "").replace(/[&<>"']/g, (c) => ESC_MAP[c]);
const el = (id) => document.getElementById(id);

function cleanPath(raw) {
  let s = String(raw || "").trim();
  if (s.toLowerCase().startsWith("file://")) {
    try { s = decodeURIComponent(s.replace(/^file:\/\/\/?/i, "")); } catch { s = s.replace(/^file:\/\/\/?/i, ""); }
  }
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^\/[a-zA-Z]:\//.test(s) ? s.slice(1) : s;
}

function toWorkspaceRelative(rawTarget, workspaceRoot) {
  const target = String(rawTarget || "-").trim();
  if (!workspaceRoot || !/^([a-zA-Z]:[\\/]|\/[^/\s]|file:\/\/)/i.test(target)) return target;
  const normT = cleanPath(target);
  const normR = cleanPath(workspaceRoot);
  if (normT.toLowerCase() === normR.toLowerCase()) return ".";
  return normT.toLowerCase().startsWith(normR.toLowerCase() + "/") ? normT.slice(normR.length + 1) : normT;
}

function formatMmSs(remMs) {
  if (remMs <= 0) return "00:00";
  const sec = Math.ceil(remMs / 1000);
  return `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
}

const pad2 = (n) => String(n).padStart(2, "0");

function formatTurnTime(tsMs) {
  if (typeof tsMs !== "number" || !Number.isFinite(tsMs) || tsMs <= 0) return { text: "—", title: "" };
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return { text: "—", title: "" };
  const dmy = `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}`;
  const hms = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return { text: `${dmy} ${hms}`, title: `${dmy}/${d.getFullYear()} ${hms}` };
}

function zoneStyle(zone) {
  if (zone === "EVICTION_RISK") return { cls: "b-danger", color: "var(--ci-danger)", label: "EVICTION ≥300K" };
  if (zone === "LONG_CONTEXT") return { cls: "b-high", color: "var(--ci-high)", label: "LONG-CTX ≥200K" };
  if (zone === "APROXIMANDO_200K") return { cls: "b-warn", color: "var(--ci-warn)", label: "NEAR 200K" };
  return { cls: "b-ok", color: "var(--ci-ok)", label: "HEALTHY" };
}

let activeTab = "live";
let turnsMode = "last12";
let pinnedId = "";
let activeRootId = "";
let lastSameFamily = false;
let lastState = null;
let pollSeq = 0;
let ttlLoaded = false;
let ttlLoading = false;
let ttlData = null;
let ttlError = "";
let refreshController = null;

function collapseAllAccordions() {
  for (const ui of [breakdownUi, hygieneUi, subagentsUi]) if (ui) ui.collapse();
}

function setTab(tab, opts) {
  const prevTab = activeTab;
  activeTab = tab;
  el("tabLive").classList.toggle("active", tab === "live");
  el("tabTurns").classList.toggle("active", tab === "turns");
  el("tabMine").classList.toggle("active", tab === "mine");
  el("tabTtl").classList.toggle("active", tab === "ttl");
  render();
  if (refreshController) refreshController.sync();
  if (tab === "ttl" && !ttlLoaded && !ttlLoading) fetchTtlCurve(false);
  if (tab === "mine" && mineUi && !(opts && opts.skipAutoLoad)) mineUi.onTabActivated({ fromTab: prevTab });
}

function openMineForCurrentSession(sessionId) {
  const sid = sessionId || (lastState && lastState.session ? lastState.session.conversationId : "");
  setTab("mine", { skipAutoLoad: true });
  if (mineUi) mineUi.openCurrentSession(sid, { expandInlineScripts: true });
}

function openSessionFromMine(sessionId) {
  if (!sessionId) return;
  pinnedId = sessionId;
  el("sessionSelect").value = sessionId;
  collapseAllAccordions();
  setTab("turns");
  pollState();
}

el("tabLive").addEventListener("click", () => setTab("live"));
el("tabTurns").addEventListener("click", () => setTab("turns"));
el("tabMine").addEventListener("click", () => setTab("mine"));
el("tabTtl").addEventListener("click", () => setTab("ttl"));
el("btnTurnsLast12").addEventListener("click", () => { turnsMode = "last12"; render(); });
el("btnTurnsEvents").addEventListener("click", () => { turnsMode = "events"; render(); });
const breakdownUi = window.ContextBreakdownUI || null;
const hygieneUi = window.SessionHygieneUI || null;
const subagentsUi = window.SubagentTreeUI || null;
const mineUi = window.MineUI || null;
const bundleUi = window.BundleUI || null;

const uiHelpers = {
  getFetcher: () => (window.sidecar && window.sidecar.fetch) || window.fetch,
  fmt, fmtK, fmtPct, esc,
  onRefreshAll: () => (refreshController ? refreshController.refreshAll({ force: true }) : Promise.resolve()),
  onStaleChange: () => { if (refreshController) refreshController.sync(); },
  onSelectConversation: (id) => { if (!id) return; pinnedId = id; pollState(); },
  onDrilldownInMine: openMineForCurrentSession,
  onOpenSessionFromMine: openSessionFromMine,
  getActiveSessionId: () => (lastState && lastState.session ? lastState.session.conversationId : pinnedId || ""),
  getActiveSessionTitle: () => (lastState && lastState.session ? lastState.session.title || "" : ""),
  getActiveSessionAgentName: () => (lastState && lastState.agentName ? lastState.agentName : ""),
  getActiveSessionTaskTitle: () => (lastState && lastState.taskTitle ? lastState.taskTitle : ""),
  onLoadingChange: () => { if (refreshController) refreshController.sync(); },
};
for (const ui of [breakdownUi, hygieneUi, subagentsUi, mineUi, bundleUi]) { if (ui) { ui.init(uiHelpers); ui.bind(); } }
if (window.RefreshController) {
  refreshController = window.RefreshController.create({
    getActiveTab: () => activeTab, isTtlLoading: () => ttlLoading,
    isMineLoading: () => Boolean(mineUi && mineUi.isLoading()),
    pollState, fetchTtlCurve,
    refreshMine: (force) => (mineUi ? mineUi.refresh(force) : Promise.resolve()),
    getPanels: () => ({ breakdown: breakdownUi, hygiene: hygieneUi, subagents: subagentsUi }),
    getLastState: () => lastState,
  });
  refreshController.bind();
}

el("sessionSelect").addEventListener("change", (e) => {
  pinnedId = e.target.value;
  collapseAllAccordions();
  pollState();
});
el("ttlModelFilter").addEventListener("change", () => fetchTtlCurve(false));
el("ttlWsFilter").addEventListener("change", () => fetchTtlCurve(false));

el("activeBody").addEventListener("click", (e) => {
  const row = e.target instanceof Element ? e.target.closest("tr[data-id]") : null;
  if (!row) return;
  pinnedId = row.getAttribute("data-id") || "";
  el("sessionSelect").value = pinnedId;
  collapseAllAccordions();
  pollState();
});

async function detectActiveConversationId() {
  const params = new URLSearchParams(window.location.search);
  const fromUrl = params.get("conversationId") || params.get("conversation_id") || params.get("cascadeId");
  if (fromUrl) return fromUrl;
  const sc = window.sidecar;
  if (!sc) return undefined;
  for (const fn of ["getConversationId", "getActiveConversationId", "getCurrentConversationId"]) {
    if (typeof sc[fn] !== "function") continue;
    try { const v = await sc[fn](); if (typeof v === "string" && v.trim()) return v.trim(); } catch {}
  }
  for (const key of ["conversationId", "activeConversationId", "cascadeId"]) {
    if (typeof sc[key] === "string" && sc[key].trim()) return sc[key].trim();
  }
  if (sc.agent && typeof sc.agent.conversationId === "string" && sc.agent.conversationId.trim()) return sc.agent.conversationId.trim();
  return undefined;
}

const EVENT_TIPS = {
  CACHE_BUST: "Cache miss without model switch or compaction (idle < 5m or unknown gap). Protocol does not report cause — may be prefix mutation, server eviction/replica switch, or implicit cache decay.",
  CACHE_BUST_IDLE: "Cache miss after ≥ 5m idle. Protocol does not report cause or guarantee a fixed TTL — 5m is an empirical reference only (see TTL Curve).",
};
function updateTtlClock() {
  if (!lastState) return;
  const elapsed = Date.now() - lastState.updatedAtMs;
  if (lastState.session) {
    const rem = Math.max(0, lastState.ttlRemainingMs - elapsed);
    const sec = Math.ceil(rem / 1000);
    el("ttlClock").textContent = formatMmSs(rem);
    const badge = el("ttlBadge");
    if (rem <= 0) {
      badge.className = "badge b-warn"; badge.textContent = "IDLE ≥5M";
      el("ttlSub").textContent = "Higher cache miss risk after ~5m idle (not guaranteed — see TTL Curve)";
    } else if (sec <= 60) {
      badge.className = "badge b-warn"; badge.textContent = "< 1 MIN";
      el("ttlSub").textContent = "5m idle reference · implicit cache may still miss earlier (see TTL Curve)";
    } else {
      badge.className = "badge b-ok"; badge.textContent = "WARM";
      el("ttlSub").textContent = "5m idle reference · implicit cache may still miss earlier (see TTL Curve)";
    }
  }
  for (const cell of el("activeBody").querySelectorAll("td[data-ttl]")) {
    const base = Number(cell.getAttribute("data-ttl") || 0);
    const rem = Math.max(0, base - elapsed);
    cell.textContent = rem <= 0 ? "≥5m" : formatMmSs(rem);
    cell.style.color = rem <= 60_000 ? "var(--ci-warn)" : "var(--ci-fg)";
  }
}

function syncSelector(recent, state) {
  const sel = el("sessionSelect");
  const activeSession = state && state.session;
  const rootId = (state && state.rootConversationId) || "";
  const isChildFocus = Boolean(state && state.parentConversationId);
  const current = isChildFocus ? rootId : (pinnedId || sel.value);
  const rootItem = (recent || []).find((r) => r.conversationId === rootId);
  const rootTitle = rootItem ? rootItem.title : (activeSession ? activeSession.title : "");
  const rootSubCount = Number((state && state.rootSubagentCount) || 0);
  const subSuffix = rootSubCount > 0 ? ` · ${rootSubCount} sub` : "";
  const currentLabel = rootId && !pinnedId
    ? `Current Conversation — ${rootId.slice(0, 8)}${rootTitle ? ` (${rootTitle})` : ""}${subSuffix}`
    : "Current Conversation";
  sel.innerHTML = "";
  const first = document.createElement("option");
  first.value = "";
  first.textContent = currentLabel;
  sel.appendChild(first);
  let hasCurrent = !current;
  for (const item of recent || []) {
    const opt = document.createElement("option");
    opt.value = item.conversationId;
    const itemSub = item.subagentCount > 0 ? ` · ${item.subagentCount} sub` : "";
    opt.textContent = `${item.conversationId.slice(0, 8)} — ${item.title}${itemSub}`;
    if (item.conversationId === current) hasCurrent = true;
    sel.appendChild(opt);
  }
  if (current && !hasCurrent) {
    const extra = document.createElement("option");
    extra.value = current;
    extra.textContent = `${current.slice(0, 8)} — ${!isChildFocus && activeSession ? activeSession.title : "Parent"}${subSuffix}`;
    sel.appendChild(extra);
  }
  sel.value = current;
}

function renderActiveSessions(activeSessions, selectedId) {
  const list = activeSessions || [];
  el("activeCount").textContent = String(list.length);
  el("activeTable").classList.toggle("hidden", list.length === 0);
  el("activeEmpty").classList.toggle("hidden", list.length > 0);
  el("activeBody").innerHTML = list
    .map((a) => {
      const z = zoneStyle(a.zone);
      const sel = selectedId && a.conversationId === selectedId ? " selected" : "";
      const tip = `${a.title} | Model: ${a.modelLabel} | Turns: ${a.turnCount} | Zone: ${z.label} | Cache Global: ${fmtPct(a.cacheHitRatio)} / Last: ${fmtPct(a.lastTurnCacheRatio)}`;
      return `<tr class="active-row${sel}" data-id="${esc(a.conversationId)}" title="${esc(tip)}">
        <td>${esc(a.title || a.conversationId.slice(0, 8))}</td>
        <td class="r" style="color:${z.color};">${fmtK(a.currentContextTokens)}</td>
        <td class="r" data-ttl="${a.ttlRemainingMs}">${a.ttlRemainingMs <= 0 ? "≥5m" : formatMmSs(a.ttlRemainingMs)}</td>
        <td class="r">${Math.round((a.cacheHitRatio || 0) * 100)}%</td>
      </tr>`;
    })
    .join("");
}

function renderStratumRows(stratum) {
  if (!stratum || !stratum.buckets) return '<tr><td colspan="4" class="muted">No data</td></tr>';
  return stratum.buckets.map((b) => {
    const tag = b.lowSample ? `<span class="low-tag${b.transitions === 0 ? " zero" : ""}">[low sample]</span>` : "";
    const hit = b.transitions > 0 ? fmtPct(b.hitRate) : "-";
    const med = b.transitions > 0 ? fmtPct(b.medianRetention) : "-";
    const tip = `Range: ${b.rangeLabel} | Sessions: ${b.uniqueSessions} | Hits: ${b.hits} | Partial: ${b.partials} | Miss: ${b.misses}`;
    return `<tr title="${esc(tip)}"><td>${esc(b.bucket)}</td><td>${fmt(b.transitions)}${tag}</td><td class="r">${hit}</td><td class="r">${med}</td></tr>`;
  }).join("");
}

function syncFilterOptions(selectEl, items, allLabel) {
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

function renderTtlCurve() {
  if (refreshController) refreshController.sync();
  if (ttlLoading) {
    el("ttlSummary").textContent = "Scanning conversations via WAL snapshot...";
    return;
  }
  if (ttlError) {
    el("ttlSummary").textContent = `Error loading TTL curve: ${ttlError}`;
    return;
  }
  if (!ttlData || !ttlData.report) return;
  const r = ttlData.report;
  const ex = r.excludedCounts;
  const skippedText = ttlData.skippedErrors > 0 ? ` | Skipped: ${ttlData.skippedErrors}` : "";
  el("ttlSummary").textContent = `Transitions: ${fmt(r.totalTransitions)} | Sessions: ${r.sessionsWithTransitions}/${r.scannedSessions}${skippedText} | ${new Date(ttlData.computedAtMs).toLocaleTimeString()}`;
  el("ttlSummary").title = `Excluded — Switch: ${ex.modelSwitch}, Model filter: ${ex.modelFilterMismatch}, <10k prefix: ${ex.belowMinPrevTokens}, Compaction/trunc: ${ex.compactionOrTruncation}, Invalid gap: ${ex.invalidGap}`;
  el("ttlUnderMeta").textContent = `${fmt(r.under200k.totalTransitions)} trans · ${r.under200k.uniqueSessions} sess`;
  el("ttlOverMeta").textContent = `${fmt(r.atOrAbove200k.totalTransitions)} trans · ${r.atOrAbove200k.uniqueSessions} sess`;
  el("ttlUnderBody").innerHTML = renderStratumRows(r.under200k);
  el("ttlOverBody").innerHTML = renderStratumRows(r.atOrAbove200k);
}

async function fetchTtlCurve(forceRefresh) {
  if (ttlLoading) return;
  ttlLoading = true;
  ttlError = "";
  renderTtlCurve();
  try {
    const sc = window.sidecar;
    const fetcher = sc && sc.fetch ? sc.fetch : window.fetch;
    const modelFilter = el("ttlModelFilter").value;
    const workspaceFilter = el("ttlWsFilter").value;
    const res = await fetcher("/api/ttl-curve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ modelFilter: modelFilter && modelFilter !== "ALL" ? modelFilter : undefined, workspaceFilter: workspaceFilter && workspaceFilter !== "ALL" ? workspaceFilter : undefined, forceRefresh: Boolean(forceRefresh) }),
    });
    ttlData = await res.json();
    ttlLoaded = true;
    syncFilterOptions(el("ttlModelFilter"), ttlData.models, "All Models");
    syncFilterOptions(el("ttlWsFilter"), ttlData.workspaces, "All Workspaces");
  } catch (err) {
    ttlError = err && err.message ? err.message : "request failed";
  } finally {
    ttlLoading = false;
    renderTtlCurve();
  }
}

function render() {
  const isTtl = activeTab === "ttl";
  const isMine = activeTab === "mine";
  const isStandalone = isTtl || isMine;
  const s = lastState && lastState.session;
  el("sessionRow").classList.toggle("hidden", isStandalone);
  const wsBar = el("workspaceBar");
  const wsRoot = !isStandalone && lastState ? lastState.workspaceRoot : null;
  const primaryModel = !isStandalone && lastState ? lastState.primaryModel : null;
  if (wsRoot || primaryModel) {
    wsBar.textContent = wsRoot && primaryModel ? `Workspace: ${wsRoot} · ${primaryModel}` : wsRoot ? `Workspace: ${wsRoot}` : `Model: ${primaryModel}`;
    wsBar.title = wsRoot && primaryModel ? `Workspace: ${wsRoot} | Primary Model: ${primaryModel}` : wsRoot || primaryModel;
    wsBar.classList.remove("hidden");
  } else { wsBar.classList.add("hidden"); }
  if (subagentsUi) subagentsUi.onState(lastState, activeTab);
  if (mineUi) mineUi.syncActiveSession();
  if (bundleUi) bundleUi.onState(lastState);
  el("emptyBox").classList.toggle("hidden", isStandalone || !!s);
  el("viewLive").classList.toggle("hidden", isStandalone || !s || activeTab !== "live");
  el("viewTurns").classList.toggle("hidden", isStandalone || !s || activeTab !== "turns");
  el("viewMine").classList.toggle("hidden", !isMine);
  el("viewTtl").classList.toggle("hidden", !isTtl);
  if (isTtl) {
    renderTtlCurve();
    return;
  }
  if (isMine) return;
  if (!s) {
    if (breakdownUi && lastState) breakdownUi.onSessionState(null, lastState.contextLimit, { preserveOpen: lastSameFamily });
    if (hygieneUi) hygieneUi.onSessionState(null, { preserveOpen: lastSameFamily });
    return;
  }

  if (breakdownUi) breakdownUi.onSessionState(s, lastState.contextLimit, { preserveOpen: lastSameFamily });
  if (hygieneUi) hygieneUi.onSessionState(s, { preserveOpen: lastSameFamily });

  const z = zoneStyle(lastState.zone);
  const defaultLimit = Number(window.__DEFAULT_CONTEXT_LIMIT__) || 1_000_000;
  const ratio = Math.min(1, lastState.currentContextTokens / (lastState.contextLimit || defaultLimit));
  const shortId = s.conversationId.slice(0, 8);
  const label = window.MineRender && typeof window.MineRender.cleanSessionLabel === "function"
    ? window.MineRender.cleanSessionLabel(s.conversationId, s.title, lastState.agentName, lastState.taskTitle)
    : (s.title && s.title !== shortId && s.title !== s.conversationId ? s.title : "");
  const fullTitle = label ? `${shortId} — ${label}` : shortId;
  el("sessionTitle").textContent = fullTitle;
  el("sessionTitle").title = fullTitle;
  el("zoneBadge").className = `badge ${z.cls}`;
  el("zoneBadge").textContent = z.label;
  el("ctxBar").style.width = `${(ratio * 100).toFixed(1)}%`;
  el("ctxBar").style.background = z.color;
  el("ctxNumbers").textContent = `${fmt(lastState.currentContextTokens)} / ${fmt(lastState.contextLimit)}`;
  el("ctxPct").textContent = fmtPct(ratio);

  const lastTurn = s.turns[s.turns.length - 1];
  const lastRatio =
    lastTurn && lastTurn.totalInputTokens > 0 ? lastTurn.cacheReadTokens / lastTurn.totalInputTokens : 0;
  const modelName = lastTurn ? lastTurn.modelLabel : "-";
  el("kpiModel").textContent = modelName;
  el("kpiModel").title = modelName;
  el("kpiSwitches").textContent = `${s.modelSwitchCount} switches (${s.modelSwitchColdStarts} cold)`;
  el("kpiCache").textContent = `${fmtPct(s.cacheHitRatio)} / ${fmtPct(lastRatio)}`;
  el("kpiBusts").textContent = `${s.cacheBustCount} busts (${s.ttlCacheBustCount} ≥5m idle)`;
  el("kpiTotalIn").textContent = fmtK(s.totalInput);
  el("kpiFreshCache").textContent = `Fresh: ${fmtK(s.totalFreshInput)} | Cache: ${fmtK(s.totalCacheRead)}`;
  el("kpiTurns").textContent = String(s.turnCount);
  const outTot = Number(s.totalOutput || 0);
  if (outTot > 0) {
    const outThk = Number(s.totalThinking || 0);
    const outRep = typeof s.totalReply === "number" ? s.totalReply : Math.max(0, outTot - outThk);
    const thkPctInt = Math.round((outThk / outTot) * 100);
    const thkPctDec = ((outThk / outTot) * 100).toFixed(1);
    el("kpiOutput").textContent = `Output: ${fmtK(outTot)} (Thk ${fmtK(outThk)} · ${thkPctInt}% | Rep ${fmtK(outRep)})`;
    el("kpiOutput").title = `Output: ${fmt(outTot)} (Thinking: ${fmt(outThk)} · ${thkPctDec}% | Reply: ${fmt(outRep)})`;
  } else {
    el("kpiOutput").textContent = "Output: 0";
    el("kpiOutput").title = "Output: 0";
  }
  renderActiveSessions(lastState.activeSessions, s.conversationId);
  updateTtlClock();

  if (activeTab === "turns") {
    const eventsOnly = turnsMode === "events";
    el("btnTurnsLast12").classList.toggle("active", !eventsOnly);
    el("btnTurnsEvents").classList.toggle("active", eventsOnly);
    el("turnsTitle").textContent = eventsOnly ? "Event Turns" : "Last 12 Turns";
    const visibleTurns = (eventsOnly ? s.turns.filter((t) => t.event !== "NORMAL") : s.turns.slice(-12))
      .slice()
      .reverse();
    el("turnsBody").innerHTML =
      visibleTurns
        .map((t) => {
          const sign = t.deltaInputTokens >= 0 ? "+" : "";
          const time = formatTurnTime(t.timestampMs);
          const timeTitle = time.title ? ` title="${esc(time.title)}"` : "";
          const tOut = Number(t.totalOutputTokens || 0);
          const tThk = Number(t.thinkingTokens || 0);
          const tRep = Number(t.replyTokens || 0);
          const outText = tOut > 0 ? fmtK(tOut) : "—";
          const thkText = tOut > 0 ? `${Math.round((tThk / tOut) * 100)}%` : "—";
          const outTip = tOut > 0
            ? `Output: ${fmt(tOut)} (Thinking: ${fmt(tThk)} | Reply: ${fmt(tRep)})`
            : "Output: 0";
          const evTip = EVENT_TIPS[t.event];
          return `<tr><td class="nowrap">${t.genIdx}</td><td class="mono nowrap"${timeTitle}>${time.text}</td><td${evTip ? ` class="tip" title="${esc(evTip)}"` : ` title="${esc(t.event)}"`}>${esc(t.event)}</td><td class="r nowrap">${fmtK(t.freshInputTokens)}</td><td class="r nowrap">${fmtK(t.cacheReadTokens)}</td><td class="r nowrap">${sign}${fmtK(t.deltaInputTokens)}</td><td class="r nowrap" title="${esc(outTip)}">${outText}</td><td class="r nowrap" title="${esc(outTip)}">${thkText}</td></tr>`;
        })
        .join("") ||
      `<tr><td colspan="8" class="muted">${eventsOnly ? "No non-normal events in this session" : "No turns"}</td></tr>`;

    el("paretoBody").innerHTML = (s.toolPareto || []).slice(0, 10)
      .map((p) => `<tr><td title="${esc(p.toolName)}">${esc(p.toolName)}</td><td class="r">${p.calls}</td><td class="r">+${fmtK(p.attributedDeltaTokens)}</td><td class="r">${fmtK(p.quadraticTokenCost)}</td></tr>`)
      .join("") || '<tr><td colspan="4" class="muted">No data</td></tr>';

    el("injBody").innerHTML = (s.topInjections || s.injections || []).slice(0, 10)
      .map((j) => {
        const rawT = String(j.target || j.toolName || "-");
        const deltaVal = j.attributedDeltaTokens ?? j.deltaTokens ?? j.deltaInputTokens ?? 0;
        return `<tr><td>${j.turnIdx ?? j.genIdx ?? "-"}</td><td title="${esc(rawT)}">${esc(toWorkspaceRelative(rawT, lastState.workspaceRoot))}</td><td class="r">+${fmtK(deltaVal)}</td><td class="r">${fmtK(j.quadraticTokenCost)}</td></tr>`;
      }).join("") || '<tr><td colspan="4" class="muted">No injections</td></tr>';
  }
}

async function pollState() {
  const seq = ++pollSeq;
  try {
    const sc = window.sidecar;
    const workspaceUris = sc && typeof sc.getWorkspaceUris === "function" ? (await sc.getWorkspaceUris()) || [] : [];
    const activeConversationId = await detectActiveConversationId();
    const preloadProbe = !activeConversationId
      ? { href: window.location.href, sidecarKeys: sc ? Object.keys(sc) : [], agentKeys: sc && sc.agent ? Object.keys(sc.agent) : [] }
      : undefined;
    const fetcher = sc && sc.fetch ? sc.fetch : window.fetch;
    const res = await fetcher("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationId: pinnedId || undefined, activeConversationId, workspaceUris, preloadProbe }),
    });
    const nextState = await res.json();
    if (seq !== pollSeq) return false;
    const prevRootId = activeRootId;
    const nextRootId = (nextState && nextState.rootConversationId) || "";
    lastSameFamily = Boolean(prevRootId && nextRootId && prevRootId === nextRootId);
    activeRootId = nextRootId;
    lastState = nextState;
    syncSelector(lastState.recentSessions, lastState);
    el("statusDot").textContent = new Date().toLocaleTimeString();
    render();
    return true;
  } catch {
    if (seq === pollSeq) el("statusDot").textContent = "error";
    return false;
  }
}

pollState();
setInterval(pollState, 5000);
setInterval(updateTtlClock, 1000);
