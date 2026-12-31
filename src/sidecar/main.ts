import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SidecarApp } from "sidecar_sdk";
import { analyzeTtlCurve } from "../core/ttl-curve.ts";
import { resolveAntigravityDataDir, resolveSidecarSnapDir } from "../storage/node-sqlite.ts";
import type { ContextBreakdownRequest, SidecarContextBreakdownResponse } from "./breakdown.ts";
import {
  BundleApiService,
  handleBundleApiRequest,
  type BundleApiRequest,
  type SidecarBundleApiResponse,
} from "./bundle-api.ts";
import { resolveDefaultExportDir } from "./bundle-save.ts";
import { SidecarService, type StateRequest } from "./cache.ts";
import type { SessionHygieneRequest, SidecarSessionHygieneResponse } from "./hygiene.ts";
import {
  MineApiService,
  buildErrorMineResponse,
  type MineApiRequest,
  type SidecarMineResponse,
} from "./mine-api.ts";
import {
  DEFAULT_CONTEXT_LIMIT,
  buildEmptyStateResponse,
  type SidecarStateResponse,
  type SidecarTtlCurveResponse,
  type TtlCurveRequest,
} from "./state.ts";
import type { SidecarSubagentTreeResponse, SubagentTreeRequest } from "./subagents.ts";

const dataDir = resolveAntigravityDataDir();
const conversationsDir = join(dataDir, "conversations");
const summariesDbPath = join(dataDir, "conversation_summaries.db");
const snapDir = resolveSidecarSnapDir();

declare const __SIDECAR_VERSION__: string | undefined;

function resolveSidecarVersion(): string {
  if (typeof __SIDECAR_VERSION__ === "string" && __SIDECAR_VERSION__.trim()) {
    return __SIDECAR_VERSION__.trim();
  }
  for (const rel of ["../../plugin.json", "../../package.json"]) {
    try {
      const raw = JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8")) as {
        version?: unknown;
      };
      if (typeof raw.version === "string" && raw.version.trim()) {
        return raw.version.trim();
      }
    } catch {
      // Fallback to next candidate
    }
  }
  return "";
}

const sidecarVersion = resolveSidecarVersion();
const service = new SidecarService(conversationsDir, summariesDbPath, snapDir);
const mineService = new MineApiService(conversationsDir, summariesDbPath, snapDir);
const bundleService = new BundleApiService(conversationsDir, summariesDbPath, snapDir, undefined, [
  dataDir,
  conversationsDir,
]);
let loggedPreloadProbe = false;

const app = new SidecarApp();

app.page("/", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const breakdownJs = readFileSync(new URL("./breakdown-ui.js", import.meta.url), "utf8");
  const hygieneJs = readFileSync(new URL("./hygiene-ui.js", import.meta.url), "utf8");
  const subagentsJs = readFileSync(new URL("./subagents-ui.js", import.meta.url), "utf8");
  const mineRenderJs = readFileSync(new URL("./mine-render.js", import.meta.url), "utf8");
  const mineUiJs = readFileSync(new URL("./mine-ui.js", import.meta.url), "utf8");
  const refreshControllerJs = readFileSync(
    new URL("./refresh-controller.js", import.meta.url),
    "utf8",
  );
  const bundleUiJs = readFileSync(new URL("./bundle-ui.js", import.meta.url), "utf8");
  const ttlCurveUiJs = readFileSync(new URL("./ttl-curve-ui.js", import.meta.url), "utf8");
  const clientJs = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  const versionLabel = sidecarVersion ? `v${sidecarVersion} ·` : "";
  let preloadedExportDir = "";
  let preloadedExportSource = "";
  try {
    const def = resolveDefaultExportDir(bundleService.getProtectedDirs());
    preloadedExportDir = def.dir;
    preloadedExportSource = def.source;
  } catch {
    // UI falls back to action: "defaultDir" or blank (resolved on save)
  }
  const safeJson = (v: string): string => JSON.stringify(v).replace(/</g, "\\u003c");
  return html
    .replace("<!--__APP_VERSION__-->", () => versionLabel)
    .replace("<!--__DEFAULT_CONTEXT_LIMIT__-->", () => DEFAULT_CONTEXT_LIMIT.toLocaleString("en-US"))
    .replace(
      '<script src="/breakdown-ui.js"></script>',
      () =>
        `<script>\nwindow.__DEFAULT_CONTEXT_LIMIT__ = ${DEFAULT_CONTEXT_LIMIT};\nwindow.__AGY_DEFAULT_EXPORT_DIR__ = ${safeJson(preloadedExportDir)};\nwindow.__AGY_DEFAULT_EXPORT_SOURCE__ = ${safeJson(preloadedExportSource)};\n${breakdownJs}\n</script>`,
    )
    .replace('<script src="/hygiene-ui.js"></script>', () => `<script>\n${hygieneJs}\n</script>`)
    .replace('<script src="/subagents-ui.js"></script>', () => `<script>\n${subagentsJs}\n</script>`)
    .replace('<script src="/mine-render.js"></script>', () => `<script>\n${mineRenderJs}\n</script>`)
    .replace('<script src="/mine-ui.js"></script>', () => `<script>\n${mineUiJs}\n</script>`)
    .replace(
      '<script src="/refresh-controller.js"></script>',
      () => `<script>\n${refreshControllerJs}\n</script>`,
    )
    .replace('<script src="/bundle-ui.js"></script>', () => `<script>\n${bundleUiJs}\n</script>`)
    .replace('<script src="/ttl-curve-ui.js"></script>', () => `<script>\n${ttlCurveUiJs}\n</script>`)
    .replace('<script src="/client.js"></script>', () => `<script>\n${clientJs}\n</script>`);
});

app.page("/breakdown-ui.js", () =>
  readFileSync(new URL("./breakdown-ui.js", import.meta.url), "utf8"),
);
app.page("/hygiene-ui.js", () =>
  readFileSync(new URL("./hygiene-ui.js", import.meta.url), "utf8"),
);
app.page("/subagents-ui.js", () =>
  readFileSync(new URL("./subagents-ui.js", import.meta.url), "utf8"),
);
app.page("/mine-render.js", () =>
  readFileSync(new URL("./mine-render.js", import.meta.url), "utf8"),
);
app.page("/mine-ui.js", () =>
  readFileSync(new URL("./mine-ui.js", import.meta.url), "utf8"),
);
app.page("/refresh-controller.js", () =>
  readFileSync(new URL("./refresh-controller.js", import.meta.url), "utf8"),
);
app.page("/bundle-ui.js", () =>
  readFileSync(new URL("./bundle-ui.js", import.meta.url), "utf8"),
);
app.page("/ttl-curve-ui.js", () =>
  readFileSync(new URL("./ttl-curve-ui.js", import.meta.url), "utf8"),
);
app.page("/client.js", () => readFileSync(new URL("./client.js", import.meta.url), "utf8"));

app.api<StateRequest, SidecarStateResponse>("/api/state", (data) => {
  const req = data ?? {};
  if (!loggedPreloadProbe && !req.activeConversationId && req.preloadProbe) {
    loggedPreloadProbe = true;
    console.log("[agy-ctx-sidecar] preloadProbe:", JSON.stringify(req.preloadProbe));
  }

  try {
    return service.getState(req);
  } catch (err) {
    console.error("[agy-ctx-sidecar] /api/state error:", err);
    return buildEmptyStateResponse([], Date.now());
  }
});

app.api<TtlCurveRequest, SidecarTtlCurveResponse>("/api/ttl-curve", (data) => {
  const req = data ?? {};
  try {
    return service.getTtlCurve(req);
  } catch (err) {
    console.error("[agy-ctx-sidecar] /api/ttl-curve error:", err);
    return {
      report: analyzeTtlCurve([], {
        workspaceFilter: req.workspaceFilter || "ALL",
        modelFilter: req.modelFilter || undefined,
      }),
      models: [],
      workspaces: [],
      skippedErrors: 0,
      computedAtMs: Date.now(),
    };
  }
});

app.api<ContextBreakdownRequest, SidecarContextBreakdownResponse>(
  "/api/context-breakdown",
  (data) => {
    const req = data ?? {};
    try {
      return service.getContextBreakdown(req);
    } catch (err) {
      console.error("[agy-ctx-sidecar] /api/context-breakdown error:", err);
      return {
        breakdown: null,
        signature: null,
        turnCount: 0,
        computedAtMs: Date.now(),
        cached: false,
        error: err instanceof Error ? err.message : "Failed to compute context breakdown",
      };
    }
  },
);

app.api<SessionHygieneRequest, SidecarSessionHygieneResponse>(
  "/api/session-hygiene",
  (data) => {
    const req = data ?? {};
    try {
      return service.getSessionHygiene(req);
    } catch (err) {
      console.error("[agy-ctx-sidecar] /api/session-hygiene error:", err);
      return {
        report: null,
        signature: null,
        turnCount: 0,
        computedAtMs: Date.now(),
        cached: false,
        error: err instanceof Error ? err.message : "Failed to compute session hygiene",
      };
    }
  },
);

app.api<SubagentTreeRequest, SidecarSubagentTreeResponse>(
  "/api/subagent-tree",
  (data) => {
    const req = data ?? {};
    try {
      return service.getSubagentTree(req);
    } catch (err) {
      console.error("[agy-ctx-sidecar] /api/subagent-tree error:", err);
      return {
        tree: null,
        signature: null,
        computedAtMs: Date.now(),
        cached: false,
        error: err instanceof Error ? err.message : "Failed to compute subagent tree",
      };
    }
  },
);

app.api<MineApiRequest, SidecarMineResponse>("/api/mine", (data) => {
  const req = data ?? {};
  try {
    return mineService.getMineReport(req);
  } catch (err) {
    console.error("[agy-ctx-sidecar] /api/mine error:", err);
    return buildErrorMineResponse(
      {
        scope: req.scope === "current" ? "current" : "days",
        days: typeof req.days === "number" ? req.days : 5,
        sessionId: req.sessionId?.trim() ?? "",
        workspace: req.workspace?.trim() ?? "",
        withSubagents: Boolean(req.withSubagents),
      },
      err instanceof Error ? err.message : "Failed to compute mine report",
      Date.now(),
    );
  }
});

app.api<BundleApiRequest, SidecarBundleApiResponse>("/api/bundle", (data) => {
  try {
    return handleBundleApiRequest(data, bundleService, sidecarVersion);
  } catch (err) {
    console.error("[agy-ctx-sidecar] /api/bundle error:", err);
    return {
      ok: false,
      status: 500,
      error: err instanceof Error ? err.message : "Failed to build session bundle",
    };
  }
});

app.run();
