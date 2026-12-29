import { join } from "node:path";
import {
  buildBundleBaseName,
  buildBundleDocument,
  resolveBundleFamily,
} from "../core/bundle.ts";
import {
  buildBundleFiles,
  renderSingleFileMarkdown,
  stringifyBundleDocument,
} from "../core/bundle-markdown.ts";
import type { MineSessionInput } from "../core/mine.ts";
import { createZipArchive } from "../core/zip-writer.ts";
import {
  listAllConversationsNode,
  loadChildSessionSummariesNode,
  loadConversationLiveNode,
  loadSummaryHintsNode,
  statDbSignatureNode,
  type DbFileSignature,
  type LiveConversationRaw,
  type LoadConversationLiveOptions,
  type RecentDbEntry,
  type SessionSummary,
  type SummaryHint,
} from "../storage/node-sqlite.ts";
import { decodeSessionWithBreakdown } from "./breakdown.ts";
import { findHintByIdOrPrefix } from "./state.ts";

export type BundleExportMode = "md" | "zip" | "json";

export interface BundleApiRequest {
  sessionId?: string;
  mode?: string;
  compact?: boolean | string | number;
  noClimb?: boolean | string | number;
}

export interface BundleApiDeps {
  statDbSignature: (dbPath: string) => DbFileSignature | null;
  listAllConversations: (dir: string) => RecentDbEntry[];
  loadConversationLive: (
    dir: string,
    conversationId: string,
    snapDir?: string,
    options?: LoadConversationLiveOptions,
  ) => LiveConversationRaw | null;
  loadSummaryHints: (summariesDbPath: string, snapDir?: string) => Map<string, SummaryHint>;
  loadChildSessionSummaries: (
    summariesDbPathOrDataDir: string,
    parentId: string,
    snapDir?: string,
  ) => SessionSummary[];
}

export interface BuiltBundlePayload {
  status: 200;
  mode: BundleExportMode;
  filename: string;
  contentType: string;
  rootSessionId: string;
  rootShortId: string;
  requestedSessionId: string;
  climbedToParent: boolean;
  totalSessions: number;
  compact: boolean;
  bytes: Uint8Array;
  headers: Record<string, string>;
}

export interface BundleErrorPayload {
  status: 400 | 404 | 500;
  error: string;
}

export type SidecarBundleApiResponse =
  | {
      ok: true;
      status: 200;
      mode: BundleExportMode;
      filename: string;
      contentType: string;
      rootSessionId: string;
      rootShortId: string;
      requestedSessionId: string;
      climbedToParent: boolean;
      totalSessions: number;
      compact: boolean;
      byteLength: number;
      encoding: "base64" | "utf8";
      body: string;
      headers: Record<string, string>;
    }
  | {
      ok: false;
      status: 400 | 404 | 500;
      error: string;
    };

const VALID_MODES = new Set<BundleExportMode>(["md", "zip", "json"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function parseTruthyFlag(raw: boolean | string | number | undefined | null): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw !== "string") return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true";
}

function parseMode(raw: string | undefined | null): BundleExportMode | null {
  if (raw === undefined || raw === null || raw.trim() === "") return "md";
  const norm = raw.trim().toLowerCase();
  return VALID_MODES.has(norm as BundleExportMode) ? (norm as BundleExportMode) : null;
}

function toSessionSummary(
  conversationId: string,
  mtimeMs: number,
  hint: SummaryHint | null | undefined,
): SessionSummary {
  const isoFallback = mtimeMs > 0 ? new Date(mtimeMs).toISOString() : "";
  if (!hint) {
    return {
      conversationId,
      title: conversationId.slice(0, 8),
      stepCount: 0,
      lastModifiedTime: isoFallback,
      workspaceUris: [],
      parentConversationId: "",
    };
  }
  return {
    conversationId: hint.conversationId,
    title: hint.title || hint.conversationId.slice(0, 8),
    stepCount: hint.stepCount ?? 0,
    lastModifiedTime: hint.lastModifiedTime || isoFallback,
    workspaceUris: hint.workspaces,
    parentConversationId: hint.parentConversationId ?? "",
    ...(hint.agentName ? { agentName: hint.agentName } : {}),
    ...(hint.taskTitle ? { taskTitle: hint.taskTitle } : {}),
  };
}

function decodeInput(summary: SessionSummary, raw: LiveConversationRaw): MineSessionInput {
  const parsedTs = summary.lastModifiedTime ? Date.parse(summary.lastModifiedTime) : NaN;
  const { analysis, toolSteps, breakdown, subagentType, taskTitle } = decodeSessionWithBreakdown(
    summary.conversationId,
    raw,
    Number.isFinite(parsedTs) ? parsedTs : raw.fileMtimeMs,
    summary.title,
  );
  return {
    summary,
    analysis,
    toolSteps,
    contextBreakdown: breakdown,
    startedAtMs: raw.stepWindowStats?.startedAtMs ?? null,
    endedAtMs: raw.stepWindowStats?.endedAtMs ?? null,
    stepErrorCount: raw.stepWindowStats?.stepErrorCount ?? 0,
    subagentType: subagentType ?? summary.agentName ?? null,
    taskTitle: summary.taskTitle ?? taskTitle ?? null,
  };
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function contentTypeForMode(mode: BundleExportMode): string {
  if (mode === "zip") return "application/zip";
  if (mode === "json") return "application/json; charset=utf-8";
  return "text/markdown; charset=utf-8";
}

function buildHeaders(
  filename: string,
  contentType: string,
  rootSessionId: string,
  totalSessions: number,
): Record<string, string> {
  return {
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    "X-Bundle-Filename": filename,
    "X-Bundle-Root-Id": rootSessionId,
    "X-Bundle-Sessions": String(totalSessions),
  };
}

/**
 * Pure read-only Sidecar bundle builder powered by `node:sqlite` WAL snapshots.
 * Never writes files to local disk; returns in-memory UTF-8 or ZIP bytes.
 */
export class BundleApiService {
  private readonly deps: BundleApiDeps;

  constructor(
    private readonly conversationsDir: string,
    private readonly summariesDbPath: string,
    private readonly snapDir?: string,
    deps?: Partial<BundleApiDeps>,
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignatureNode,
      listAllConversations: deps?.listAllConversations ?? listAllConversationsNode,
      loadConversationLive: deps?.loadConversationLive ?? loadConversationLiveNode,
      loadSummaryHints: deps?.loadSummaryHints ?? loadSummaryHintsNode,
      loadChildSessionSummaries: deps?.loadChildSessionSummaries ?? loadChildSessionSummariesNode,
    };
  }

  private collectSummaries(): {
    allSummaries: SessionSummary[];
    byId: Map<string, SessionSummary>;
    childrenByParent: Map<string, string[]>;
  } {
    const hints = this.deps.loadSummaryHints(this.summariesDbPath, this.snapDir);
    const byId = new Map<string, SessionSummary>();
    const childrenByParent = new Map<string, string[]>();

    const addChildEdge = (parentId: string, childId: string): void => {
      if (!parentId || !childId || parentId === childId) return;
      const list = childrenByParent.get(parentId) ?? [];
      if (!list.includes(childId)) {
        list.push(childId);
        childrenByParent.set(parentId, list);
      }
    };

    for (const hint of hints.values()) {
      const summary = toSessionSummary(hint.conversationId, 0, hint);
      byId.set(summary.conversationId, summary);
      if (summary.parentConversationId) addChildEdge(summary.parentConversationId, summary.conversationId);
    }

    for (const entry of this.deps.listAllConversations(this.conversationsDir)) {
      if (!byId.has(entry.conversationId)) {
        byId.set(entry.conversationId, toSessionSummary(entry.conversationId, entry.mtimeMs, undefined));
      }
    }

    return { allSummaries: [...byId.values()], byId, childrenByParent };
  }

  private resolveTargetSummary(
    query: string,
    allSummaries: readonly SessionSummary[],
    byId: ReadonlyMap<string, SessionSummary>,
  ): SessionSummary | null {
    const qLower = query.toLowerCase();
    const exact = byId.get(query);
    if (exact) return exact;

    const hintsMap = new Map<string, SummaryHint>();
    for (const s of allSummaries) {
      hintsMap.set(s.conversationId, {
        conversationId: s.conversationId,
        title: s.title,
        workspaces: s.workspaceUris,
        parentConversationId: s.parentConversationId || undefined,
        stepCount: s.stepCount,
        lastModifiedTime: s.lastModifiedTime,
        agentName: s.agentName,
        taskTitle: s.taskTitle,
      });
    }
    const hintMatch = findHintByIdOrPrefix(hintsMap, query);
    if (hintMatch) return byId.get(hintMatch.conversationId) ?? toSessionSummary(hintMatch.conversationId, 0, hintMatch);

    const dbSig = this.deps.statDbSignature(join(this.conversationsDir, `${query}.db`));
    if (dbSig) return toSessionSummary(query, dbSig.fileMtimeMs, undefined);

    const prefixMatch = allSummaries.find((s) => s.conversationId.toLowerCase().startsWith(qLower));
    if (prefixMatch) return prefixMatch;

    const diskMatch = this.deps
      .listAllConversations(this.conversationsDir)
      .find((d) => d.conversationId.toLowerCase().startsWith(qLower));
    return diskMatch ? toSessionSummary(diskMatch.conversationId, diskMatch.mtimeMs, undefined) : null;
  }

  private loadOne(summary: SessionSummary): MineSessionInput | null {
    const raw = this.deps.loadConversationLive(
      this.conversationsDir,
      summary.conversationId,
      this.snapDir,
      { includeLastGenBlob: true },
    );
    if (!raw) return null;
    return decodeInput(summary, raw);
  }

  buildBundlePayload(
    req: BundleApiRequest,
    inspectorVersion = "dev",
  ): BuiltBundlePayload | BundleErrorPayload {
    const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
    if (!sessionId) {
      return { status: 400, error: "Query parameter 'sessionId' is required" };
    }

    const mode = parseMode(typeof req.mode === "string" ? req.mode : undefined);
    if (!mode) {
      return {
        status: 400,
        error: `Invalid 'mode' value: "${String(req.mode)}". Expected md, zip, or json`,
      };
    }

    const compact = parseTruthyFlag(req.compact);
    const noClimb = parseTruthyFlag(req.noClimb);
    const { allSummaries, byId, childrenByParent } = this.collectSummaries();
    const targetSummary = this.resolveTargetSummary(sessionId, allSummaries, byId);
    if (!targetSummary) {
      return { status: 404, error: `Session not found: ${sessionId}` };
    }

    // Ensure direct children from SQLite summary query are also discovered if hints were partial
    for (const child of this.deps.loadChildSessionSummaries(
      this.summariesDbPath,
      targetSummary.conversationId,
      this.snapDir,
    )) {
      if (!byId.has(child.conversationId)) {
        byId.set(child.conversationId, child);
        allSummaries.push(child);
      }
      if (child.parentConversationId) {
        const list = childrenByParent.get(child.parentConversationId) ?? [];
        if (!list.includes(child.conversationId)) {
          list.push(child.conversationId);
          childrenByParent.set(child.parentConversationId, list);
        }
      }
    }

    const family = resolveBundleFamily(allSummaries, childrenByParent, targetSummary, { noClimb });
    const parentInput = this.loadOne(family.rootSummary);
    if (!parentInput) {
      return { status: 404, error: `Session database not found or unreadable: ${family.rootSessionId}` };
    }

    const descendantInputs: MineSessionInput[] = [];
    for (const childSummary of family.descendantSummaries) {
      try {
        const loaded = this.loadOne(childSummary);
        if (loaded) descendantInputs.push(loaded);
      } catch {
        // Skip transiently unreadable descendant DBs without aborting the family export
      }
    }

    const doc = buildBundleDocument({
      requestedSessionId: family.requestedSessionId,
      rootSessionId: family.rootSessionId,
      climbedToParent: family.climbedToParent,
      inspectorVersion: inspectorVersion || "dev",
      compact,
      parentInput,
      descendantInputs,
      depthById: family.depthById,
      parentById: family.parentById,
    });

    const baseName = buildBundleBaseName(doc.meta.rootSessionId);
    const filename = `${baseName}.${mode}`;
    const contentType = contentTypeForMode(mode);

    let bytes: Uint8Array;
    if (mode === "zip") {
      const files = buildBundleFiles(doc);
      bytes = createZipArchive(files.map((f) => ({ name: f.name, content: f.content })));
    } else if (mode === "json") {
      bytes = encoder.encode(stringifyBundleDocument(doc));
    } else {
      bytes = encoder.encode(renderSingleFileMarkdown(doc));
    }

    const headers = buildHeaders(filename, contentType, doc.meta.rootSessionId, doc.meta.totalSessions);
    return {
      status: 200,
      mode,
      filename,
      contentType,
      rootSessionId: doc.meta.rootSessionId,
      rootShortId: doc.meta.rootShortId,
      requestedSessionId: doc.meta.requestedSessionId,
      climbedToParent: doc.meta.climbedToParent,
      totalSessions: doc.meta.totalSessions,
      compact,
      bytes,
      headers,
    };
  }
}

/**
 * Standard Fetch `GET /api/bundle?sessionId=...&mode=md|zip|json&compact=1&noClimb=1` handler.
 */
export function handleBundleHttpRequest(
  request: Request | URL | string,
  service: BundleApiService,
  inspectorVersion = "dev",
): Response {
  const url =
    request instanceof URL
      ? request
      : new URL(typeof request === "string" ? request : request.url, "http://localhost");
  const params = url.searchParams;
  const result = service.buildBundlePayload(
    {
      sessionId: params.get("sessionId") ?? undefined,
      mode: params.get("mode") ?? undefined,
      compact: params.get("compact") ?? undefined,
      noClimb: params.get("noClimb") ?? undefined,
    },
    inspectorVersion,
  );

  if (result.status !== 200) {
    return new Response(JSON.stringify({ error: result.error }), {
      status: result.status,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  const bodyBytes = new Uint8Array(result.bytes.byteLength);
  bodyBytes.set(result.bytes);
  return new Response(bodyBytes, {
    status: 200,
    headers: result.headers,
  });
}

/**
 * JSON-RPC adapter for `SidecarApp.api("/api/bundle", ...)` matching the
 * documented `sidecar_sdk` contract (`(data: TReq) => TRes`).
 */
export function handleBundleApiRequest(
  data: BundleApiRequest | undefined,
  service: BundleApiService,
  inspectorVersion = "dev",
): SidecarBundleApiResponse {
  const result = service.buildBundlePayload(data ?? {}, inspectorVersion);
  if (result.status !== 200) {
    return { ok: false, status: result.status, error: result.error };
  }

  const isBinary = result.mode === "zip";
  return {
    ok: true,
    status: 200,
    mode: result.mode,
    filename: result.filename,
    contentType: result.contentType,
    rootSessionId: result.rootSessionId,
    rootShortId: result.rootShortId,
    requestedSessionId: result.requestedSessionId,
    climbedToParent: result.climbedToParent,
    totalSessions: result.totalSessions,
    compact: result.compact,
    byteLength: result.bytes.byteLength,
    encoding: isBinary ? "base64" : "utf8",
    body: isBinary ? toBase64(result.bytes) : decoder.decode(result.bytes),
    headers: result.headers,
  };
}
