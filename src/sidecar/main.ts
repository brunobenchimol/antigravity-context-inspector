import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SidecarApp } from "sidecar_sdk";
import { analyzeTtlCurve } from "../core/ttl-curve.ts";
import { resolveAntigravityDataDir, resolveSidecarSnapDir } from "../storage/node-sqlite.ts";
import { SidecarService, type StateRequest } from "./cache.ts";
import {
  DEFAULT_CONTEXT_LIMIT,
  type SidecarStateResponse,
  type SidecarTtlCurveResponse,
  type TtlCurveRequest,
} from "./state.ts";

const dataDir = resolveAntigravityDataDir();
const conversationsDir = join(dataDir, "conversations");
const summariesDbPath = join(dataDir, "conversation_summaries.db");
const snapDir = resolveSidecarSnapDir();

const service = new SidecarService(conversationsDir, summariesDbPath, snapDir);
let loggedPreloadProbe = false;

const app = new SidecarApp();

app.page("/", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("./client.js", import.meta.url), "utf8");
  return html.replace('<script src="/client.js"></script>', () => `<script>\n${js}\n</script>`);
});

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
    return {
      session: null,
      workspaceRoot: null,
      contextLimit: DEFAULT_CONTEXT_LIMIT,
      currentContextTokens: 0,
      zone: "SAUDAVEL",
      lastActivityMs: 0,
      ttlRemainingMs: 0,
      workspaceMatched: false,
      recentSessions: [],
      activeSessions: [],
      updatedAtMs: Date.now(),
    };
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

app.run();
