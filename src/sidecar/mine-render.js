(function () {
  const MAX_DETAIL_ROWS = 30;

  function isInlineBucket(cmd) {
    const s = String(cmd || "");
    return s.endsWith(":inline_script") || s === "ps:inventory";
  }

  function abbreviateModel(label) {
    if (!label) return "—";
    return String(label)
      .trim()
      .replace(/^Gemini\s+/i, "G")
      .replace(/\s*\(High\)\s*$/i, " (H)")
      .replace(/\s*\(Medium\)\s*$/i, " (M)")
      .replace(/\s*\(Low\)\s*$/i, " (L)")
      .replace(/\s+Lite$/i, "-L");
  }

  function compactPath(rawPath) {
    const norm = String(rawPath || "").replace(/\\/g, "/");
    const parts = norm.split("/").filter(Boolean);
    if (parts.length > 2) return `.../${parts.slice(-2).join("/")}`;
    return norm || "-";
  }

  function formatTurnRefs(refs) {
    const arr = Array.isArray(refs) ? refs : [];
    if (arr.length === 0) return "—";
    const head = arr.slice(0, 3).map((t) => `T${t}`).join(",");
    return arr.length > 3 ? `${head} +${arr.length - 3}` : head;
  }

  function cleanSessionLabel(sessionId, sessionTitle, agentName, taskTitle) {
    const normId = String(sessionId || "").trim().toLowerCase();
    const shortId = normId.slice(0, 8);
    const isRedundant = (val) => {
      const s = String(val || "").trim().toLowerCase();
      return !s || s === "(sem título)" || s === "(direto do .db)" || s === normId || (shortId.length > 0 && s === shortId);
    };
    const role = String(agentName || "").trim().replace(/^\[+|\]+$/g, "").trim();
    const cleanRole = isRedundant(role) ? "" : role;
    const normTask = (val) => {
      const s = String(val || "").trim();
      if (isRedundant(s)) return "";
      if (cleanRole && s.replace(/^\[+|\]+$/g, "").trim().toLowerCase() === cleanRole.toLowerCase()) return "";
      return s;
    };
    const chosenTask = normTask(taskTitle) || normTask(sessionTitle);
    if (chosenTask && cleanRole) return `${chosenTask} [${cleanRole}]`;
    if (chosenTask) return chosenTask;
    return cleanRole ? `[${cleanRole}]` : "";
  }

  function formatCurrentSessionPill(sessionId, sessionTitle, agentName, taskTitle) {
    const sid = String(sessionId || "").trim();
    if (!sid) return "No active session";
    const label = cleanSessionLabel(sid, sessionTitle, agentName, taskTitle);
    return `Session: ${sid.slice(0, 8)}${label ? ` — ${label}` : ""}`;
  }

  function renderKpiStrip(data, ctx) {
    const r = data.report;
    const h = r.header;
    const k = data.kpis || {};
    const isCurrent = data.scope === "current";
    const primaryScore = r.sessionScores && r.sessionScores.find((s) => s.conversationId === data.sessionId);
    const scoreAgent = primaryScore ? primaryScore.agentName : "";
    const scoreTask = primaryScore ? primaryScore.taskTitle : "";
    const curLabel = isCurrent ? cleanSessionLabel(data.sessionId, data.sessionTitle, scoreAgent, scoreTask) : "";
    const scopeSub = isCurrent
      ? curLabel || (data.sessionId ? data.sessionId.slice(0, 8) : "Current")
      : `Last ${data.days}d · ${data.workspace ? compactPath(data.workspace) : "All ws"}`;
    const inlinePct = Number(k.inlineSharePct || 0);
    const inlineCls = inlinePct >= 30 ? "bd-dup-hi" : "";
    const dupReads = Number(k.totalDuplicateReads || 0);
    const dupTok = Number(k.totalDuplicateTokens || 0);
    const dupCls = dupTok > 0 ? "bd-dup-hi" : "";

    const idleTip = `Idle T0 Est. — Fresh: ${ctx.fmt(k.idleFreshEst)} | Cache: ${ctx.fmt(k.idleCacheEst)} | Baseline T0: ${ctx.fmt(h.baselineT0)} (${h.baselineOrigin})`;
    const inlineTip = `${ctx.fmt(k.totalInlineCalls)} inline script call(s) out of ${ctx.fmt(k.totalCommands)} run_command calls (${inlinePct.toFixed(1)}%)`;
    const dupTip = `${ctx.fmt(dupReads)} duplicate file read(s) totaling ~${ctx.fmt(dupTok)} tokens`;

    return `<div class="sub-rollup-grid">
      <div class="card mine-kpi" title="${ctx.esc(`Valid sessions: ${ctx.fmt(h.validSessions)} | Valid turns: ${ctx.fmt(h.validTurns)} | Discarded low-turn: ${ctx.fmt(h.discardedLowTurns)}`)}">
        <div class="kpi-label">Sessions / Turns</div>
        <div class="mine-kpi-val mono">${ctx.fmt(h.validSessions)} / ${ctx.fmt(h.validTurns)}</div>
        <div class="kpi-sub title-trunc" title="${ctx.esc(scopeSub)}">${ctx.esc(scopeSub)}</div>
      </div>
      <div class="card mine-kpi" title="${ctx.esc(idleTip)}">
        <div class="kpi-label">Idle T0 Tax</div>
        <div class="mine-kpi-val mono">${ctx.fmtK(k.idleFreshEst)} / ${ctx.fmtK(k.idleCacheEst)}</div>
        <div class="kpi-sub">Fresh / Cache est.</div>
      </div>
      <div class="card mine-kpi" title="${ctx.esc(inlineTip)}">
        <div class="kpi-label">Inline Script Share</div>
        <div class="mine-kpi-val mono ${inlineCls}">${inlinePct.toFixed(1)}%</div>
        <div class="kpi-sub mono">${ctx.fmt(k.totalInlineCalls)} / ${ctx.fmt(k.totalCommands)} cmds</div>
      </div>
      <div class="card mine-kpi" title="${ctx.esc(dupTip)}">
        <div class="kpi-label">Duplicate Reads</div>
        <div class="mine-kpi-val mono ${dupCls}">${ctx.fmt(dupReads)} dup · ${ctx.fmtK(dupTok)}</div>
        <div class="kpi-sub">${dupTok > 0 ? "Est. duplicate tok" : "No duplicate reads"}</div>
      </div>
    </div>`;
  }

  function renderInlineBreakdown(data, ctx) {
    const inline = data.report.inlineScripts;
    const isCurrent = data.scope === "current";
    if (!inline || inline.totalInlineCalls === 0) {
      return '<div class="muted mine-inline-panel">No inline script commands detected in this scope.</div>';
    }

    const groupRows = (inline.groups || [])
      .map((g) => {
        const errCls = g.errors > 0 ? "bd-dup-hi" : "muted";
        const refVal = isCurrent ? formatTurnRefs(g.turnRefs) : ctx.fmt(g.sessionCount);
        const refTip = isCurrent
          ? `Turns: ${(g.turnRefs || []).map((t) => `T${t}`).join(", ") || "—"}`
          : `${g.sessionCount} session(s)`;
        const commitNote = g.gitCommitCalls > 0 ? ` | git commit: ${g.gitCommitCalls}` : "";
        const rowTip = `${g.subcategory} (${g.primaryBucket}) | ${g.calls} calls (${g.sharePct.toFixed(1)}%) | ${g.errors} err${commitNote} | ${g.sample}`;
        return `<tr title="${ctx.esc(rowTip)}">
          <td class="mono nowrap">${ctx.esc(g.subcategory)}</td>
          <td class="r nowrap">${ctx.fmt(g.calls)}</td>
          <td class="r nowrap">${g.sharePct.toFixed(1)}%</td>
          <td class="r nowrap ${errCls}">${ctx.fmt(g.errors)}</td>
          <td class="r nowrap" title="${ctx.esc(refTip)}">${ctx.esc(refVal)}</td>
          <td class="mono" title="${ctx.esc(g.sample)}">${ctx.esc(g.sample || "—")}</td>
        </tr>`;
      })
      .join("");

    let detailHtml = "";
    if (isCurrent) {
      const events = inline.events || [];
      const shown = events.slice(0, MAX_DETAIL_ROWS);
      const detailRows = shown
        .map((ev) => {
          const tLabel = ev.turnIndex !== null && ev.turnIndex !== undefined ? `T${ev.turnIndex}` : "—";
          const stCls = ev.isError ? "bd-dup-hi" : "muted";
          const stText = ev.isError ? "ERR" : "OK";
          const tip = `${tLabel} · ${ev.subcategory} (${ev.bucket}) · ${stText} | ${ev.compactCommand}`;
          return `<tr title="${ctx.esc(tip)}">
            <td class="mono nowrap">${tLabel}</td>
            <td class="mono nowrap">${ctx.esc(ev.subcategory)}</td>
            <td class="mono nowrap ${stCls}">${stText}</td>
            <td class="mono" title="${ctx.esc(ev.compactCommand)}">${ctx.esc(ev.compactCommand)}</td>
          </tr>`;
        })
        .join("");
      const moreCount = Math.max(0, events.length - shown.length);
      detailHtml = `<div class="hyg-subhdr row between" style="margin-top:8px;">
          <span class="muted">Per-Turn Detail</span>
          <span class="mono muted">${shown.length}${moreCount > 0 ? ` / ${events.length}` : ""}</span>
        </div>
        <table>
          <colgroup><col style="width:36px;" /><col style="width:156px;" /><col style="width:42px;" /><col style="width:auto;" /></colgroup>
          <thead><tr><th>T#</th><th class="nowrap">Subcategory</th><th>Status</th><th>Command</th></tr></thead>
          <tbody class="mono">${detailRows}</tbody>
        </table>
        ${moreCount > 0 ? `<div class="muted" style="margin-top:4px;font-size:10.5px;">+${moreCount} more inline command(s) not shown</div>` : ""}`;
    }

    const refHeader = isCurrent ? "Turns" : "Sess";
    const refWidth = isCurrent ? "66px" : "42px";
    return `<div class="mine-inline-panel">
      <div class="hyg-subhdr muted" style="margin-top:0;">GROUP BY Subcategory</div>
      <table>
        <colgroup><col style="width:156px;" /><col style="width:40px;" /><col style="width:44px;" /><col style="width:34px;" /><col style="width:${refWidth};" /><col style="width:auto;" /></colgroup>
        <thead><tr><th class="nowrap">Subcategory</th><th class="r">Calls</th><th class="r">%</th><th class="r">Err</th><th class="r">${refHeader}</th><th>Sample</th></tr></thead>
        <tbody class="mono">${groupRows}</tbody>
      </table>
      ${detailHtml}
    </div>`;
  }

  function renderCommandsCard(data, state, ctx) {
    const r = data.report;
    const k = data.kpis || {};
    const isCurrent = data.scope === "current";
    const topCmds = (r.topCommands || []).slice(0, 12);
    const chains = r.topCommandChains || [];
    const inlineCalls = Number(k.totalInlineCalls || 0);
    const inlinePct = Number(k.inlineSharePct || 0);
    const expanded = Boolean(state.inlineExpanded);

    const cmdRows = topCmds
      .map((c) => {
        const inlineHit = isInlineBucket(c.command);
        const errCls = c.errors > 0 ? "bd-dup-hi" : "muted";
        const rowCls = inlineHit ? ' class="active-row mine-inline-bucket"' : "";
        const rowAttr = inlineHit ? ' data-mine-inline-toggle="1"' : "";
        const tip = `${c.command} | ${c.calls} calls | ${c.errors} err | Δ +${ctx.fmt(c.deltaTokensTotal)} | AUC ${ctx.fmt(c.aucTotal)}${inlineHit ? " | Click to toggle Inline Scripts Breakdown" : ""}`;
        const sessTd = isCurrent ? "" : `<td class="r nowrap">${ctx.fmt(c.sessions)}</td>`;
        const marker = inlineHit ? '<span class="mine-inline-tag" title="Inline script bucket">▸</span>' : "";
        return `<tr${rowCls}${rowAttr} title="${ctx.esc(tip)}">
          <td class="mono">${marker}${ctx.esc(c.command)}</td>
          ${sessTd}
          <td class="r nowrap">${ctx.fmt(c.calls)}</td>
          <td class="r nowrap ${errCls}">${ctx.fmt(c.errors)}</td>
          <td class="r nowrap">+${ctx.fmtK(c.deltaTokensTotal)}</td>
          <td class="r nowrap">${ctx.fmtK(c.aucTotal)}</td>
        </tr>`;
      })
      .join("");

    const colgroup = isCurrent
      ? '<colgroup><col style="width:auto;" /><col style="width:44px;" /><col style="width:38px;" /><col style="width:70px;" /><col style="width:58px;" /></colgroup>'
      : '<colgroup><col style="width:auto;" /><col style="width:40px;" /><col style="width:44px;" /><col style="width:38px;" /><col style="width:70px;" /><col style="width:58px;" /></colgroup>';
    const sessTh = isCurrent ? "" : '<th class="r nowrap">Sess</th>';

    const chainsHtml =
      chains.length > 0
        ? `<details class="bd-details" style="margin-top:8px;">
            <summary class="bd-summary">
              <span class="bd-chev" aria-hidden="true">▸</span>
              <span>Repetitive Chains (${chains.length})</span>
            </summary>
            <div class="bd-body">
              <table>
                ${
                  isCurrent
                    ? '<colgroup><col style="width:auto;" /><col style="width:48px;" /></colgroup>'
                    : '<colgroup><col style="width:auto;" /><col style="width:42px;" /><col style="width:48px;" /></colgroup>'
                }
                <thead><tr><th>Chain</th>${isCurrent ? "" : '<th class="r">Sess</th>'}<th class="r">Count</th></tr></thead>
                <tbody class="mono">${chains
                  .map(
                    (ch) => `<tr title="${ctx.esc(`${ch.chain} (${ch.kind}, ${ch.occurrences}x across ${ch.sessions} session(s))`)}">
                      <td class="mono">${ctx.esc(ch.chain)}</td>
                      ${isCurrent ? "" : `<td class="r nowrap">${ctx.fmt(ch.sessions)}</td>`}
                      <td class="r nowrap">${ctx.fmt(ch.occurrences)}x</td>
                    </tr>`,
                  )
                  .join("")}</tbody>
              </table>
            </div>
          </details>`
        : "";

    return `<div class="card">
      <div class="row between">
        <strong class="tip" title="Top 12 normalized run_command buckets ranked by quadratic cost (AUC). Click any inline bucket row to inspect subcategories.">Top 12 Normalized Commands</strong>
        <span class="kpi-sub mono">${ctx.fmt(k.totalCommands)} calls</span>
      </div>
      ${
        topCmds.length > 0
          ? `<table style="margin-top:6px;">
              ${colgroup}
              <thead><tr><th>Command</th>${sessTh}<th class="r nowrap">Calls</th><th class="r nowrap">Err</th><th class="r nowrap">Δ</th><th class="r nowrap">AUC</th></tr></thead>
              <tbody class="mono">${cmdRows}</tbody>
            </table>`
          : '<div class="muted" style="margin-top:6px;">No run_command calls recorded in this scope.</div>'
      }
      <div style="margin-top:8px;">
        <button type="button" class="bd-summary mine-inline-btn${expanded ? " is-open" : ""}" data-mine-inline-toggle="1" aria-expanded="${expanded ? "true" : "false"}">
          <span class="bd-chev" aria-hidden="true">▸</span>
          <span>Inline Scripts Breakdown (${ctx.fmt(inlineCalls)} calls · ${inlinePct.toFixed(1)}%)</span>
        </button>
        ${expanded ? renderInlineBreakdown(data, ctx) : ""}
      </div>
      ${chainsHtml}
    </div>`;
  }

  function renderScoreboardCard(data, ctx) {
    const scores = data.report.sessionScores || [];
    const rows = scores
      .map((s) => {
        const prefix = s.parentConversationId ? "↳ " : "";
        const label =
          cleanSessionLabel(s.conversationId, s.title, s.agentName, s.taskTitle) ||
          s.conversationId.slice(0, 8);
        const dupCls = s.duplicateReadsTokens > 0 ? "bd-dup-hi" : "";
        const dupPart =
          s.duplicateReadsTokens > 0
            ? `${ctx.fmt(s.duplicateReadsCount)} · ${ctx.fmtK(s.duplicateReadsTokens)}`
            : String(s.duplicateReadsCount);
        const readsText = `${ctx.fmt(s.uniqueReadsCount)} / ${dupPart}`;
        const topDupNote = s.topDuplicatePath
          ? ` | Top dup: ${s.topDuplicatePath} (${s.topDuplicateReads}x, ~${ctx.fmt(s.topDuplicateTokens)} tok)`
          : "";
        const pagNote =
          (s.paginatedReadsCount || 0) > 0 || (s.paginatedReadsTokens || 0) > 0
            ? ` | Paginated: ${s.paginatedReadsCount} (~${ctx.fmt(s.paginatedReadsTokens)})`
            : "";
        const tip = `${s.conversationId} | ${label} | Workspace: ${s.workspaceLabel} | Profile: ${s.profile} | Model: ${s.primaryModel || "—"} | Turns: ${s.turns} | Context: ${ctx.fmt(s.currentContextTokens)} | Unique: ${s.uniqueReadsCount} (~${ctx.fmt(s.uniqueReadsTokens)})${pagNote} | Dup: ${s.duplicateReadsCount} (~${ctx.fmt(s.duplicateReadsTokens)})${topDupNote} | Click to open in Turns & AUC`;
        const cellTip = `Unique: ${s.uniqueReadsCount} (~${ctx.fmt(s.uniqueReadsTokens)})${pagNote} | Dup: ${s.duplicateReadsCount} (~${ctx.fmt(s.duplicateReadsTokens)})`;
        return `<tr class="active-row" data-mine-session-id="${ctx.esc(s.conversationId)}" title="${ctx.esc(tip)}">
          <td class="mine-sess-cell">${ctx.esc(prefix + label)}</td>
          <td class="mono muted nowrap" title="${ctx.esc(s.primaryModel || "—")}">${ctx.esc(abbreviateModel(s.primaryModel))}</td>
          <td class="r nowrap">${ctx.fmt(s.turns)}</td>
          <td class="r nowrap">${ctx.fmtK(s.currentContextTokens)}</td>
          <td class="r nowrap ${dupCls}" title="${ctx.esc(cellTip)}">${ctx.esc(readsText)}</td>
        </tr>`;
      })
      .join("");

    return `<div class="card">
      <div class="row between">
        <strong class="tip" title="Mined sessions ranked by duplicate read waste and context size. Click a row to open it in Turns &amp; AUC.">Session Scoreboard</strong>
        <span class="kpi-sub mono">${ctx.fmt(scores.length)} sess · click to inspect</span>
      </div>
      ${
        scores.length > 0
          ? `<table style="margin-top:6px;">
              <colgroup><col style="width:auto;" /><col style="width:114px;" /><col style="width:32px;" /><col style="width:54px;" /><col style="width:128px;" /></colgroup>
              <thead><tr><th>Session</th><th class="nowrap">Model</th><th class="r nowrap">T</th><th class="r nowrap">Ctx</th><th class="r nowrap tip" title="Unique reads / Duplicate reads (and wasted duplicate tokens)">Uniq / Dup</th></tr></thead>
              <tbody class="mono">${rows}</tbody>
            </table>`
          : '<div class="muted" style="margin-top:6px;">No sessions matched the selected filters.</div>'
      }
    </div>`;
  }

  function renderSecondaryAccordions(data, ctx) {
    const r = data.report;
    const matrix = r.idleTaxMatrix || [];
    const earlyReads = r.topEarlyReads || [];
    const pairs = r.coEditedPairs || [];

    const matrixRows = matrix
      .map((m) => {
        const tip = `${m.workspaceLabel} · ${m.profile} | ${m.sessions} sess | ${m.turns} turns | Avg T0: ${ctx.fmt(m.avgT0Fresh)} | MCP=0: ${ctx.fmtPct(m.pctMcpZero)} | Busts: ${m.busts} | Idle Fresh: ${ctx.fmt(m.idleFreshEst)} | Idle Cache: ${ctx.fmt(m.idleCacheEst)}`;
        return `<tr title="${ctx.esc(tip)}">
          <td>${ctx.esc(m.workspaceLabel)}</td>
          <td class="mono">${ctx.esc(m.profile)}</td>
          <td class="r nowrap">${ctx.fmt(m.sessions)}</td>
          <td class="r nowrap">${ctx.fmtK(m.avgT0Fresh)}</td>
          <td class="r nowrap">${ctx.fmtK(m.idleFreshEst)}/${ctx.fmtK(m.idleCacheEst)}</td>
        </tr>`;
      })
      .join("");

    const earlyRows = earlyReads
      .slice(0, 10)
      .map((f) => {
        const tip = `${f.workspaceLabel}: ${f.filePath} | ${f.sessions} sess | ${f.readsT1T3} reads (T1–T3) | Avg Δ +${ctx.fmt(f.avgDeltaTokens)} | AUC ${ctx.fmt(f.aucTotalT1T3)}`;
        return `<tr title="${ctx.esc(tip)}">
          <td class="mono">${ctx.esc(compactPath(f.filePath))}</td>
          <td class="r nowrap">${ctx.fmt(f.sessions)}</td>
          <td class="r nowrap">${ctx.fmt(f.readsT1T3)}</td>
          <td class="r nowrap">${ctx.fmtK(f.aucTotalT1T3)}</td>
        </tr>`;
      })
      .join("");

    const pairRows = pairs
      .map((p) => {
        const label = `${compactPath(p.fileA)} ↔ ${compactPath(p.fileB)}`;
        const tip = `${p.workspaceLabel} | ${p.fileA} ↔ ${p.fileB} | ${p.sessions}/${p.workspaceSessions} sess (${ctx.fmtPct(p.pctWorkspace)}) | ${p.calls} calls | Avg turns: ${p.avgTurns}`;
        return `<tr title="${ctx.esc(tip)}">
          <td class="mono">${ctx.esc(label)}</td>
          <td class="r nowrap">${ctx.fmt(p.sessions)}</td>
          <td class="r nowrap">${ctx.fmt(p.calls)}</td>
          <td class="r nowrap">${p.avgTurns}</td>
        </tr>`;
      })
      .join("");

    return `<div class="card">
      <details class="bd-details bd-card-top">
        <summary class="bd-summary">
          <span class="bd-chev" aria-hidden="true">▸</span>
          <span>Prefix &amp; Step 0 (${matrix.length} profiles · ${earlyReads.length} early)</span>
        </summary>
        <div class="bd-body">
          <div class="hyg-subhdr muted" style="margin-top:0;">Workspace × Profile Matrix</div>
          ${
            matrix.length > 0
              ? `<table>
                  <colgroup><col style="width:auto;" /><col style="width:94px;" /><col style="width:36px;" /><col style="width:50px;" /><col style="width:84px;" /></colgroup>
                  <thead><tr><th>Workspace</th><th>Profile</th><th class="r">Sess</th><th class="r">Avg T0</th><th class="r">Idle F/C</th></tr></thead>
                  <tbody class="mono">${matrixRows}</tbody>
                </table>`
              : '<div class="muted">No prefix matrix rows</div>'
          }
          <div class="hyg-subhdr muted">Top Early Reads (T1–T3)</div>
          ${
            earlyReads.length > 0
              ? `<table>
                  <colgroup><col style="width:auto;" /><col style="width:38px;" /><col style="width:44px;" /><col style="width:58px;" /></colgroup>
                  <thead><tr><th>File</th><th class="r">Sess</th><th class="r">Reads</th><th class="r">AUC</th></tr></thead>
                  <tbody class="mono">${earlyRows}</tbody>
                </table>`
              : '<div class="muted">No early non-transient reads in T1–T3</div>'
          }
        </div>
      </details>
    </div>
    <div class="card">
      <details class="bd-details bd-card-top">
        <summary class="bd-summary">
          <span class="bd-chev" aria-hidden="true">▸</span>
          <span>Hot Co-Edits (${pairs.length})</span>
        </summary>
        <div class="bd-body">
          ${
            pairs.length > 0
              ? `<table>
                  <colgroup><col style="width:auto;" /><col style="width:38px;" /><col style="width:44px;" /><col style="width:46px;" /></colgroup>
                  <thead><tr><th>Co-Edited Pair</th><th class="r">Sess</th><th class="r">Calls</th><th class="r">Avg T</th></tr></thead>
                  <tbody class="mono">${pairRows}</tbody>
                </table>`
              : '<div class="muted">No recurring co-edited file pairs detected in this scope.</div>'
          }
        </div>
      </details>
    </div>`;
  }

  function renderMineContent(data, state, ctx) {
    if (!data || !data.report) return "";
    return [
      renderKpiStrip(data, ctx),
      renderCommandsCard(data, state, ctx),
      renderScoreboardCard(data, ctx),
      renderSecondaryAccordions(data, ctx),
    ].join("");
  }

  window.MineRender = {
    isInlineBucket,
    cleanSessionLabel,
    formatCurrentSessionPill,
    renderMineContent,
  };
})();
