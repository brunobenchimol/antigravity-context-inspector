(function () {
  let ctx = null;
  let lastState = null;
  let open = false;
  let busy = false;
  let feedbackTimer = null;
  let compact = false;
  let currentNodeOnly = false;
  let feedbackText = "";
  let feedbackKind = "";

  const byId = (id) => document.getElementById(id);
  const fmtKb = (bytes) => `${(Number(bytes || 0) / 1024).toFixed(1)} KB`;

  function getActiveSessionInfo() {
    const s = lastState && lastState.session ? lastState.session : null;
    const sessionId = s && s.conversationId ? s.conversationId : "";
    const rootId = (lastState && lastState.rootConversationId) || sessionId;
    const isSubagent = Boolean(lastState && lastState.parentConversationId && sessionId && sessionId !== rootId);
    const subCount = Number((lastState && lastState.rootSubagentCount) || 0);
    return { sessionId, rootId, isSubagent, subCount };
  }

  function clearFeedbackTimer() {
    if (feedbackTimer) {
      clearTimeout(feedbackTimer);
      feedbackTimer = null;
    }
  }

  function setFeedback(text, kind, autoClearMs) {
    clearFeedbackTimer();
    feedbackText = text || "";
    feedbackKind = kind || "";
    renderFeedback();
    if (feedbackText && autoClearMs > 0) {
      feedbackTimer = setTimeout(() => {
        feedbackText = "";
        feedbackKind = "";
        renderFeedback();
      }, autoClearMs);
    }
  }

  function renderFeedback() {
    const el = byId("exportFeedback");
    if (!el) return;
    if (!feedbackText) {
      el.textContent = "";
      el.className = "export-feedback hidden";
      return;
    }
    el.textContent = feedbackText;
    el.className = `export-feedback${feedbackKind ? ` is-${feedbackKind}` : ""}`;
  }

  function syncUi() {
    const btn = byId("exportBtn");
    const pop = byId("exportPopover");
    const scopeEl = byId("exportScope");
    const noClimbWrap = byId("exportNoClimbWrap");
    const noClimbInput = byId("exportNoClimbChk");
    const compactInput = byId("exportCompactChk");
    const labelEl = byId("exportBtnLabel");
    if (!btn || !pop) return;

    const info = getActiveSessionInfo();
    const hasSession = Boolean(info.sessionId);
    btn.disabled = !hasSession || busy;
    btn.setAttribute("aria-expanded", String(open && hasSession));
    pop.classList.toggle("hidden", !open || !hasSession);
    if (labelEl) labelEl.textContent = busy ? "Exporting..." : "Export ▾";

    if (!info.isSubagent && currentNodeOnly) {
      currentNodeOnly = false;
    }
    if (noClimbWrap) noClimbWrap.classList.toggle("hidden", !info.isSubagent);
    if (noClimbInput) {
      noClimbInput.disabled = !info.isSubagent || busy;
      noClimbInput.checked = info.isSubagent && currentNodeOnly;
    }
    if (compactInput) {
      compactInput.disabled = busy;
      compactInput.checked = compact;
    }

    if (scopeEl) {
      if (!hasSession) {
        scopeEl.textContent = "No active session";
      } else if (info.isSubagent && currentNodeOnly) {
        scopeEl.textContent = `${info.sessionId.slice(0, 8)} · Current node only`;
      } else {
        const subPart = info.subCount === 1 ? "1 sub" : `${info.subCount} sub`;
        scopeEl.textContent = `${(info.rootId || info.sessionId).slice(0, 8)} · Parent + ${subPart}`;
      }
    }

    const actionButtons = pop.querySelectorAll("button[data-export-action]");
    for (const ab of actionButtons) {
      ab.disabled = !hasSession || busy;
    }
    renderFeedback();
  }

  function closePopover() {
    if (!open) return;
    open = false;
    syncUi();
  }

  function togglePopover() {
    if (busy || !getActiveSessionInfo().sessionId) return;
    open = !open;
    if (open) setFeedback("", "", 0);
    syncUi();
  }

  function decodeBase64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function requestBundle(mode) {
    const info = getActiveSessionInfo();
    if (!info.sessionId) throw new Error("No active session selected");
    const fetcher = ctx && ctx.getFetcher ? ctx.getFetcher() : window.fetch;
    const payload = {
      sessionId: info.sessionId,
      mode,
      compact: Boolean(compact),
      noClimb: Boolean(info.isSubagent && currentNodeOnly),
    };

    const res = await fetcher("/api/bundle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const contentType = (res.headers && res.headers.get("Content-Type")) || "";
    if (!res.ok) {
      let msg = `Export failed (${res.status})`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.error) msg = errJson.error;
      } catch {
        // Ignore parse error and keep HTTP status message
      }
      throw new Error(msg);
    }

    // Raw binary/text HTTP response path (e.g., direct GET /api/bundle server)
    const headerFilename = res.headers && res.headers.get("X-Bundle-Filename");
    if (headerFilename && !contentType.toLowerCase().includes("application/json")) {
      const blob = await res.blob();
      const text = mode === "md" ? await blob.text() : null;
      return {
        filename: headerFilename,
        contentType: contentType || blob.type || "application/octet-stream",
        blob,
        text,
        byteLength: blob.size,
      };
    }

    const data = await res.json();
    if (data && data.ok === false) {
      throw new Error(data.error || `Export failed (${data.status || res.status})`);
    }
    if (data && data.ok === true && typeof data.body === "string") {
      const mime = data.contentType || "application/octet-stream";
      const bytes = data.encoding === "base64" ? decodeBase64ToBytes(data.body) : new TextEncoder().encode(data.body);
      const blob = new Blob([bytes], { type: mime });
      return {
        filename: data.filename || `agy-ctx-bundle-${info.rootId.slice(0, 8)}.${mode}`,
        contentType: mime,
        blob,
        text: data.encoding === "utf8" ? data.body : null,
        byteLength: data.byteLength || bytes.byteLength,
      };
    }

    // Fallback when endpoint returned raw JSON document directly
    const rawText = JSON.stringify(data, null, compact ? 0 : 2);
    const rawBytes = new TextEncoder().encode(rawText);
    return {
      filename: headerFilename || `agy-ctx-bundle-${info.rootId.slice(0, 8)}.json`,
      contentType: "application/json; charset=utf-8",
      blob: new Blob([rawBytes], { type: "application/json; charset=utf-8" }),
      text: rawText,
      byteLength: rawBytes.byteLength,
    };
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  async function copyTextWithFallback(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Fallback below for restricted WebViews
      }
    }
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (!ok) throw new Error("Clipboard copy was blocked by the WebView");
  }

  async function runAction(action) {
    if (busy || !getActiveSessionInfo().sessionId) return;
    busy = true;
    setFeedback("Exporting...", "muted", 0);
    syncUi();

    try {
      if (action === "copy-md") {
        const result = await requestBundle("md");
        const mdText = result.text !== null ? result.text : await result.blob.text();
        await copyTextWithFallback(mdText);
        setFeedback(`Copied Markdown (${fmtKb(result.byteLength)})`, "ok", 4500);
      } else {
        const mode = action === "zip" ? "zip" : action === "json" ? "json" : "md";
        const result = await requestBundle(mode);
        triggerDownload(result.blob, result.filename);
        setFeedback(`Downloaded ${result.filename} (${fmtKb(result.byteLength)})`, "ok", 5000);
      }
    } catch (err) {
      const msg = err && err.message ? err.message : "Export failed";
      setFeedback(msg, "err", 7000);
    } finally {
      busy = false;
      syncUi();
    }
  }

  function handleDocClick(e) {
    if (!open) return;
    const wrap = byId("exportWrap");
    if (wrap && e.target instanceof Node && !wrap.contains(e.target)) {
      closePopover();
    }
  }

  function handleKeyDown(e) {
    if (open && e.key === "Escape") {
      e.preventDefault();
      closePopover();
      const btn = byId("exportBtn");
      if (btn) btn.focus();
    }
  }

  window.BundleUI = {
    init(helpers) {
      ctx = helpers;
    },
    bind() {
      const btn = byId("exportBtn");
      const compactInput = byId("exportCompactChk");
      const noClimbInput = byId("exportNoClimbChk");
      const pop = byId("exportPopover");
      if (btn) btn.addEventListener("click", (e) => { e.stopPropagation(); togglePopover(); });
      if (compactInput) compactInput.addEventListener("change", (e) => { compact = Boolean(e.target.checked); syncUi(); });
      if (noClimbInput) noClimbInput.addEventListener("change", (e) => { currentNodeOnly = Boolean(e.target.checked); syncUi(); });
      if (pop) {
        pop.addEventListener("click", (e) => {
          const target = e.target instanceof Element ? e.target.closest("button[data-export-action]") : null;
          if (!target) return;
          runAction(target.getAttribute("data-export-action"));
        });
      }
      document.addEventListener("click", handleDocClick);
      document.addEventListener("keydown", handleKeyDown);
      syncUi();
    },
    onState(state) {
      lastState = state || null;
      syncUi();
    },
    collapse() {
      closePopover();
    },
  };
})();
