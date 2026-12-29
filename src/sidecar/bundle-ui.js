(function () {
  const STORAGE_KEY_DIR = "agy-ctx-export-dir";
  const FALLBACK_PLACEHOLDER = "Enter folder path (or leave blank for default)";

  let ctx = null;
  let lastState = null;
  let open = false;
  let busy = false;
  let defaultDir = "";
  let defaultDirSource = "";
  let defaultDirLoaded = false;
  let defaultDirLoading = false;
  let outputDir = "";
  let compact = false;
  let currentNodeOnly = false;
  let feedback = null; // { kind: "ok" | "err" | "muted", title: string, path?: string }
  let copyPathResetTimer = null;

  const byId = (id) => document.getElementById(id);
  const fmtKb = (bytes) => `${(Number(bytes || 0) / 1024).toFixed(1)} KB`;

  function readStoredDir() {
    try {
      const v = window.localStorage && window.localStorage.getItem(STORAGE_KEY_DIR);
      return v ? v.trim() : "";
    } catch {
      return "";
    }
  }

  function writeStoredDir(dir) {
    try {
      if (!window.localStorage) return;
      if (dir) window.localStorage.setItem(STORAGE_KEY_DIR, dir);
      else window.localStorage.removeItem(STORAGE_KEY_DIR);
    } catch {
      // Ignore storage restrictions inside WebViews
    }
  }

  function getActiveSessionInfo() {
    const s = lastState && lastState.session ? lastState.session : null;
    const sessionId = s && s.conversationId ? s.conversationId : "";
    const rootId = (lastState && lastState.rootConversationId) || sessionId;
    const isSubagent = Boolean(
      lastState && lastState.parentConversationId && sessionId && sessionId !== rootId,
    );
    const subCount = Number((lastState && lastState.rootSubagentCount) || 0);
    return { sessionId, rootId, isSubagent, subCount };
  }

  function describeValue(v) {
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    if (typeof v !== "object") return typeof v;
    const keys = Object.keys(v);
    return keys.length > 0 ? `keys: ${keys.join(", ")}` : "empty object";
  }

  function callBundleApi(payload) {
    const fetcher = ctx && ctx.getFetcher ? ctx.getFetcher() : window.fetch;
    return Promise.resolve(
      fetcher("/api/bundle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }),
    ).then(async (res) => {
      if (!res || typeof res !== "object") {
        throw new Error(`Invalid response from /api/bundle (${describeValue(res)})`);
      }

      const isResponseLike =
        typeof res.json === "function" || typeof res.text === "function";
      let status = typeof res.status === "number" ? res.status : 0;
      let contentType = "";
      try {
        contentType = (res.headers && typeof res.headers.get === "function" && res.headers.get("Content-Type")) || "";
      } catch {
        contentType = "";
      }

      let json = undefined;
      let rawText = "";
      let parseErr = "";

      if (!isResponseLike) {
        json = res;
      } else if (typeof res.text === "function") {
        rawText = await res.text();
        if (rawText) {
          try {
            json = JSON.parse(rawText);
          } catch (err) {
            parseErr = err && err.message ? err.message : "JSON parse error";
          }
        }
      } else {
        try {
          json = await res.json();
        } catch (err) {
          parseErr = err && err.message ? err.message : "JSON parse error";
        }
      }

      const hasOkFlag = typeof res.ok === "boolean";
      if (hasOkFlag && !res.ok) {
        const apiErr = json && typeof json === "object" && json.error ? String(json.error) : "";
        const snippet = rawText ? rawText.replace(/\s+/g, " ").trim().slice(0, 140) : "";
        throw new Error(apiErr || snippet || `Export failed (HTTP ${status || "error"})`);
      }

      // Raw text fallback for copy actions when server returns plain markdown/json text
      if (
        (json === undefined || json === null) &&
        rawText &&
        payload &&
        payload.action === "copy" &&
        !contentType.toLowerCase().includes("application/json")
      ) {
        return {
          ok: true,
          status: status || 200,
          action: "copy",
          mode: payload.mode || "md",
          encoding: "utf8",
          body: rawText,
          byteLength: rawText.length,
        };
      }

      if (!json || typeof json !== "object") {
        const detail = parseErr || (rawText ? rawText.replace(/\s+/g, " ").trim().slice(0, 120) : describeValue(json));
        throw new Error(
          `Unexpected response from /api/bundle (status ${status || "unknown"}, ${contentType || "no content-type"}): ${detail}`,
        );
      }

      if (json.ok === false || (typeof json.ok !== "boolean" && typeof json.error === "string" && json.error)) {
        throw new Error(json.error || `Export failed (${json.status || status || "error"})`);
      }
      if (
        payload && payload.action === "copy" && payload.mode === "json" &&
        typeof json.ok !== "boolean" && typeof json.body !== "string" && json.meta && json.sessions
      ) {
        const body = rawText || JSON.stringify(json, null, payload.compact ? 0 : 2);
        const bytes = typeof TextEncoder === "function" ? new TextEncoder().encode(body).byteLength : body.length;
        return { ok: true, status: status || 200, action: "copy", mode: "json", encoding: "utf8", body, byteLength: bytes };
      }
      return json;
    });
  }

  function setDirPlaceholder(text) {
    const input = byId("exportDirInput");
    if (input) input.placeholder = text;
  }

  function applyPreloadedDefaultDir() {
    const pre =
      typeof window.__AGY_DEFAULT_EXPORT_DIR__ === "string"
        ? window.__AGY_DEFAULT_EXPORT_DIR__.trim()
        : "";
    if (!pre) return false;
    defaultDir = pre;
    defaultDirSource =
      typeof window.__AGY_DEFAULT_EXPORT_SOURCE__ === "string"
        ? window.__AGY_DEFAULT_EXPORT_SOURCE__.trim()
        : "";
    defaultDirLoaded = true;
    if (!outputDir) outputDir = defaultDir;
    setDirPlaceholder(FALLBACK_PLACEHOLDER);
    return true;
  }

  async function ensureDefaultDir(forceApply) {
    if (defaultDirLoading) return;
    if (defaultDirLoaded && !forceApply) return;
    defaultDirLoading = true;
    try {
      const data = await callBundleApi({ action: "defaultDir" });
      if (!data || typeof data.defaultDir !== "string" || !data.defaultDir.trim()) {
        throw new Error(
          (data && data.error) || "Could not resolve default export folder from sidecar API",
        );
      }
      defaultDir = data.defaultDir.trim();
      defaultDirSource = data.source || "";
      defaultDirLoaded = true;
      setDirPlaceholder(FALLBACK_PLACEHOLDER);
      if (forceApply || !outputDir) {
        outputDir = defaultDir;
        const input = byId("exportDirInput");
        if (input) input.value = outputDir;
      }
      if (feedback && feedback.kind === "err") setFeedback("", "");
    } catch (err) {
      setDirPlaceholder(FALLBACK_PLACEHOLDER);
      const msg = err && err.message ? err.message : "Could not resolve default export folder";
      setFeedback("err", msg);
    } finally {
      defaultDirLoading = false;
      syncUi();
    }
  }

  function setFeedback(kind, title, savedPath) {
    feedback = title ? { kind, title, path: savedPath || "" } : null;
    if (copyPathResetTimer) {
      clearTimeout(copyPathResetTimer);
      copyPathResetTimer = null;
    }
    renderFeedback();
  }

  function renderFeedback() {
    const box = byId("exportFeedback");
    const msgEl = byId("exportFeedbackMsg");
    const pathRow = byId("exportPathRow");
    const pathEl = byId("exportSavedPath");
    const copyPathBtn = byId("exportCopyPathBtn");
    if (!box || !msgEl) return;

    if (!feedback) {
      box.className = "export-feedback hidden";
      msgEl.textContent = "";
      if (pathRow) pathRow.classList.add("hidden");
      if (pathEl) pathEl.textContent = "";
      return;
    }

    box.className = `export-feedback is-${feedback.kind}`;
    msgEl.textContent = feedback.title;
    const hasPath = Boolean(feedback.path);
    if (pathRow) pathRow.classList.toggle("hidden", !hasPath);
    if (pathEl) {
      pathEl.textContent = feedback.path || "";
      pathEl.title = feedback.path || "";
    }
    if (copyPathBtn && !copyPathResetTimer) {
      copyPathBtn.textContent = "Copy Path";
      copyPathBtn.disabled = false;
    }
  }

  function syncUi() {
    const btn = byId("exportBtn");
    const pop = byId("exportPopover");
    const scopeEl = byId("exportScope");
    const dirInput = byId("exportDirInput");
    const dirSourceEl = byId("exportDirSource");
    const resetBtn = byId("exportDirResetBtn");
    const noClimbWrap = byId("exportNoClimbWrap");
    const noClimbInput = byId("exportNoClimbChk");
    const compactInput = byId("exportCompactChk");
    const labelEl = byId("exportBtnLabel");
    if (!btn || !pop) return;

    const info = getActiveSessionInfo();
    const hasSession = Boolean(info.sessionId);
    btn.disabled = !hasSession;
    btn.setAttribute("aria-expanded", String(open && hasSession));
    pop.classList.toggle("hidden", !open || !hasSession);
    if (labelEl) labelEl.textContent = busy ? "Exporting..." : "Export ▾";

    if (!info.isSubagent && currentNodeOnly) currentNodeOnly = false;
    if (noClimbWrap) noClimbWrap.classList.toggle("hidden", !info.isSubagent);
    if (noClimbInput) {
      noClimbInput.disabled = !info.isSubagent || busy;
      noClimbInput.checked = info.isSubagent && currentNodeOnly;
    }
    if (compactInput) {
      compactInput.disabled = busy;
      compactInput.checked = compact;
    }
    if (dirInput) {
      if (document.activeElement !== dirInput && dirInput.value !== outputDir) {
        dirInput.value = outputDir;
      }
      dirInput.disabled = busy;
    }
    if (resetBtn) resetBtn.disabled = busy;
    if (dirSourceEl) {
      const label =
        defaultDir && outputDir === defaultDir && defaultDirSource
          ? `Default: ${defaultDirSource}`
          : outputDir
            ? "Custom folder"
            : "";
      dirSourceEl.textContent = label;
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
    for (const ab of actionButtons) ab.disabled = !hasSession || busy;
    renderFeedback();
  }

  function closePopover() {
    if (!open) return;
    open = false;
    syncUi();
  }

  function togglePopover() {
    if (!getActiveSessionInfo().sessionId) return;
    open = !open;
    if (open) {
      if (!outputDir) outputDir = readStoredDir();
      ensureDefaultDir(false);
    }
    syncUi();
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
    const info = getActiveSessionInfo();
    if (busy || !info.sessionId) return;
    busy = true;
    setFeedback("muted", "Exporting...");
    syncUi();

    try {
      const common = {
        sessionId: info.sessionId,
        compact: Boolean(compact),
        noClimb: Boolean(info.isSubagent && currentNodeOnly),
      };

      if (action === "copy-md" || action === "copy-json") {
        const mode = action === "copy-json" ? "json" : "md";
        const data = await callBundleApi({ ...common, action: "copy", mode });
        if (!data || typeof data !== "object" || typeof data.body !== "string") {
          throw new Error(`Invalid copy payload from /api/bundle (${describeValue(data)})`);
        }
        await copyTextWithFallback(data.body);
        const label = mode === "json" ? "JSON" : "Markdown";
        setFeedback("ok", `Copied ${label} (${fmtKb(data.byteLength || data.body.length)})`);
      } else {
        const dirInput = byId("exportDirInput");
        const chosenDir = (dirInput ? dirInput.value : outputDir).trim();
        outputDir = chosenDir;
        const mode = action === "zip" ? "zip" : action === "json" ? "json" : action === "dir" ? "dir" : "md";
        const data = await callBundleApi({
          ...common,
          action: "save",
          mode,
          outputDir: chosenDir || undefined,
        });
        if (!data || typeof data !== "object" || typeof data.savedPath !== "string" || !data.savedPath) {
          throw new Error(`Invalid save payload from /api/bundle (${describeValue(data)})`);
        }
        if (chosenDir && (!defaultDir || chosenDir !== defaultDir)) {
          writeStoredDir(data.targetDir || chosenDir);
        } else if (!chosenDir && data.targetDir) {
          outputDir = data.targetDir;
          if (dirInput) dirInput.value = data.targetDir;
        }
        const summary =
          mode === "dir"
            ? `Saved folder (${data.fileCount} files · ${fmtKb(data.bytes)})`
            : `Saved ${data.filename} (${fmtKb(data.bytes)})`;
        setFeedback("ok", summary, data.savedPath);
      }
    } catch (err) {
      const msg = err && err.message ? err.message : "Export failed";
      setFeedback("err", msg);
    } finally {
      busy = false;
      syncUi();
    }
  }

  async function handleCopyPath() {
    if (!feedback || !feedback.path) return;
    const btn = byId("exportCopyPathBtn");
    try {
      await copyTextWithFallback(feedback.path);
      if (btn) btn.textContent = "Copied!";
      if (copyPathResetTimer) clearTimeout(copyPathResetTimer);
      copyPathResetTimer = setTimeout(() => {
        copyPathResetTimer = null;
        const current = byId("exportCopyPathBtn");
        if (current) current.textContent = "Copy Path";
      }, 1500);
    } catch (err) {
      setFeedback("err", err && err.message ? err.message : "Could not copy path");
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
      outputDir = readStoredDir();
      applyPreloadedDefaultDir();
    },
    bind() {
      const btn = byId("exportBtn");
      const dirInput = byId("exportDirInput");
      const resetBtn = byId("exportDirResetBtn");
      const compactInput = byId("exportCompactChk");
      const noClimbInput = byId("exportNoClimbChk");
      const copyPathBtn = byId("exportCopyPathBtn");
      const pop = byId("exportPopover");

      if (btn) btn.addEventListener("click", (e) => { e.stopPropagation(); togglePopover(); });
      if (dirInput) dirInput.addEventListener("input", (e) => { outputDir = e.target.value; syncUi(); });
      if (resetBtn) {
        resetBtn.addEventListener("click", () => {
          writeStoredDir("");
          outputDir = "";
          ensureDefaultDir(true);
        });
      }
      if (compactInput) compactInput.addEventListener("change", (e) => { compact = Boolean(e.target.checked); syncUi(); });
      if (noClimbInput) noClimbInput.addEventListener("change", (e) => { currentNodeOnly = Boolean(e.target.checked); syncUi(); });
      if (copyPathBtn) copyPathBtn.addEventListener("click", handleCopyPath);
      if (pop) {
        pop.addEventListener("click", (e) => {
          e.stopPropagation();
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
