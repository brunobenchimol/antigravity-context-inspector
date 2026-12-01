import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SidecarApp } from "sidecar_sdk";
import { analyzeSession } from "../core/analyzer.ts";
import { parseGenMetadata } from "../core/gen-metadata.ts";
import { parseToolStep } from "../core/steps.ts";
import {
  listRecentConversationsNode,
  loadConversationLiveNode,
  loadSummaryHintsNode,
  resolveAntigravityDataDir,
} from "../storage/node-sqlite.ts";
import {
  classifyContextZone,
  computeTtlRemainingMs,
  resolveWorkspaceRoot,
  selectTargetSession,
  type SessionCandidate,
  type SidecarStateResponse,
} from "./state.ts";

interface StateRequest {
  conversationId?: string;
  workspaceUris?: string[];
  activeConversationId?: string;
  preloadProbe?: {
    href: string;
    sidecarKeys: string[];
    agentKeys: string[];
  };
}

const dataDir = resolveAntigravityDataDir();
const conversationsDir = join(dataDir, "conversations");
const summariesDbPath = join(dataDir, "conversation_summaries.db");

let hintsCache = loadSummaryHintsNode(summariesDbPath);
let hintsLoadedAt = Date.now();
let loggedPreloadProbe = false;

function getHints(): typeof hintsCache {
  if (Date.now() - hintsLoadedAt > 15_000) {
    hintsCache = loadSummaryHintsNode(summariesDbPath);
    hintsLoadedAt = Date.now();
  }
  return hintsCache;
}

function buildState(req: StateRequest): SidecarStateResponse {
  const nowMs = Date.now();

  if (!loggedPreloadProbe && !req?.activeConversationId && req?.preloadProbe) {
    loggedPreloadProbe = true;
    console.log("[agy-ctx-sidecar] preloadProbe:", JSON.stringify(req.preloadProbe));
  }

  const hints = getHints();
  const recentDbs = listRecentConversationsNode(conversationsDir, 25);

  const candidates: SessionCandidate[] = recentDbs.map((entry) => {
    const hint = hints.get(entry.conversationId);
    return {
      conversationId: entry.conversationId,
      title: hint?.title || entry.conversationId.slice(0, 8),
      mtimeMs: entry.mtimeMs,
      workspaces: hint?.workspaces ?? [],
    };
  });

  const targetId = req?.conversationId || req?.activeConversationId;
  if (
    targetId &&
    !candidates.some((c) => c.conversationId === targetId || c.conversationId.startsWith(targetId))
  ) {
    const hint = hints.get(targetId);
    candidates.unshift({
      conversationId: targetId,
      title: hint?.title || targetId.slice(0, 8),
      mtimeMs: nowMs,
      workspaces: hint?.workspaces ?? [],
    });
  }

  const recentSessions = candidates.slice(0, 20).map((c) => ({
    conversationId: c.conversationId,
    title: c.title,
    mtimeMs: c.mtimeMs,
  }));

  const { chosen, workspaceMatched } = selectTargetSession(candidates, {
    conversationId: req?.conversationId,
    workspaceUris: req?.workspaceUris,
    activeConversationId: req?.activeConversationId,
  });

  if (!chosen) {
    return {
      session: null,
      workspaceRoot: null,
      contextLimit: 512_000,
      currentContextTokens: 0,
      zone: "SAUDAVEL",
      lastActivityMs: 0,
      ttlRemainingMs: 0,
      workspaceMatched: false,
      recentSessions,
      updatedAtMs: nowMs,
    };
  }

  const raw = loadConversationLiveNode(conversationsDir, chosen.conversationId);
  if (!raw || raw.genRows.length === 0) {
    return {
      session: null,
      workspaceRoot: resolveWorkspaceRoot(chosen.workspaces, req?.workspaceUris ?? [], []),
      contextLimit: 512_000,
      currentContextTokens: 0,
      zone: "SAUDAVEL",
      lastActivityMs: chosen.mtimeMs,
      ttlRemainingMs: computeTtlRemainingMs(chosen.mtimeMs, nowMs),
      workspaceMatched,
      recentSessions,
      updatedAtMs: nowMs,
    };
  }

  const genTurns = raw.genRows.map((r) => parseGenMetadata(r.idx, r.data));
  const toolSteps = raw.stepRows
    .map((r) => parseToolStep(r.idx, r.step_type, r.status, r.has_error === 1, r.step_payload))
    .filter((x): x is NonNullable<typeof x> => x !== null);

  const session = analyzeSession(
    {
      conversationId: chosen.conversationId,
      title: chosen.title,
      lastModifiedTime: new Date(raw.fileMtimeMs).toISOString(),
    },
    genTurns,
    toolSteps,
  );

  let latestStepTs = 0;
  for (const st of toolSteps) {
    const ts = st.completedAtMs ?? st.createdAtMs ?? 0;
    if (ts > latestStepTs) latestStepTs = ts;
  }

  const lastTurn = session.turns[session.turns.length - 1];
  const lastTurnRaw = genTurns[genTurns.length - 1];
  const currentContextTokens = lastTurn?.totalInputTokens ?? 0;
  const lastActivityMs = Math.max(latestStepTs, raw.fileMtimeMs);
  const workspaceRoot = resolveWorkspaceRoot(
    chosen.workspaces,
    req?.workspaceUris ?? [],
    toolSteps.map((st) => st.target),
  );

  return {
    session,
    workspaceRoot,
    contextLimit: lastTurnRaw?.contextLimitTokens || 512_000,
    currentContextTokens,
    zone: classifyContextZone(currentContextTokens),
    lastActivityMs,
    ttlRemainingMs: computeTtlRemainingMs(lastActivityMs, nowMs),
    workspaceMatched,
    recentSessions,
    updatedAtMs: nowMs,
  };
}

const app = new SidecarApp();

app.page("/", () => readFileSync(new URL("./index.html", import.meta.url), "utf8"));

app.api<StateRequest, SidecarStateResponse>("/api/state", (data) => {
  try {
    return buildState(data ?? {});
  } catch (err) {
    console.error("[agy-ctx-sidecar] buildState error:", err);
    return {
      session: null,
      workspaceRoot: null,
      contextLimit: 512_000,
      currentContextTokens: 0,
      zone: "SAUDAVEL",
      lastActivityMs: 0,
      ttlRemainingMs: 0,
      workspaceMatched: false,
      recentSessions: [],
      updatedAtMs: Date.now(),
    };
  }
});

app.run();