import { dirname, join } from "node:path";
import { buildBundleBaseName, buildBundleDocument, resolveBundleFamily } from "../core/bundle.ts";
import {
  buildBundleFiles,
  renderSingleFileMarkdown,
  stringifyBundleDocument,
  type RenderedBundleFile,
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
import {
  resolveDefaultExportDir,
  saveBundleToDisk,
  validateTargetDir,
  type BundleSaveMode,
  type DefaultDirSource,
  type TargetDirOptions,
} from "./bundle-save.ts";
import { findHintByIdOrPrefix } from "./state.ts";

export type BundleExportMode = "md" | "zip" | "json";
export type BundleApiAction = "defaultDir" | "save" | "copy";

export interface BundleApiRequest {
  action?: BundleApiAction | string;
  sessionId?: string;
  mode?: string;
  compact?: boolean | string | number;
  noClimb?: boolean | string | number;
  outputDir?: string;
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
  status: 200; mode: BundleSaveMode; baseName: string; filename: string; contentType: string;
  rootSessionId: string; rootShortId: string; requestedSessionId: string; climbedToParent: boolean;
  totalSessions: number; compact: boolean; bytes: Uint8Array; files?: RenderedBundleFile[];
  headers: Record<string, string>;
}

export interface BundleErrorPayload { status: 400 | 403 | 404 | 500; error: string; }

export type SidecarBundleApiResponse =
  | { ok: true; status: 200; action: "defaultDir"; defaultDir: string; source: DefaultDirSource }
  | {
      ok: true; status: 200; action: "save"; mode: BundleSaveMode; savedPath: string;
      filename: string; bytes: number; fileCount: number; sessions: number;
      rootSessionId: string; rootShortId: string; climbedToParent: boolean;
      targetDir: string; defaultSource?: DefaultDirSource;
    }
  | {
      ok: true; status: 200; action?: "copy"; mode: BundleExportMode; filename: string;
      contentType: string; rootSessionId: string; rootShortId: string; requestedSessionId: string;
      climbedToParent: boolean; totalSessions: number; compact: boolean; byteLength: number;
      encoding: "base64" | "utf8"; body: string; headers: Record<string, string>;
    }
  | { ok: false; status: 400 | 403 | 404 | 500; error: string };

const VALID_COPY_MODES = new Set<BundleExportMode>(["md", "zip", "json"]);
const VALID_SAVE_MODES = new Set<BundleSaveMode>(["md", "zip", "json", "dir"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function parseTruthyFlag(raw: boolean | string | number | undefined | null): boolean {
  if (raw === true || raw === 1) return true;
  if (typeof raw !== "string") return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true";
}

function parseMode(raw: string | undefined | null, allowDir: boolean): BundleSaveMode | null {
  if (raw === undefined || raw === null || raw.trim() === "") return "md";
  const norm = raw.trim().toLowerCase();
  if (allowDir) {
    return VALID_SAVE_MODES.has(norm as BundleSaveMode) ? (norm as BundleSaveMode) : null;
  }
  return VALID_COPY_MODES.has(norm as BundleExportMode) ? (norm as BundleExportMode) : null;
}

function toSessionSummary(conversationId: string, mtimeMs: number, hint: SummaryHint | null | undefined): SessionSummary {
  const isoFallback = mtimeMs > 0 ? new Date(mtimeMs).toISOString() : "";
  if (!hint) {
    return { conversationId, title: conversationId.slice(0, 8), stepCount: 0, lastModifiedTime: isoFallback, workspaceUris: [], parentConversationId: "" };
  }
  return {
    conversationId: hint.conversationId, title: hint.title || hint.conversationId.slice(0, 8),
    stepCount: hint.stepCount ?? 0, lastModifiedTime: hint.lastModifiedTime || isoFallback,
    workspaceUris: hint.workspaces, parentConversationId: hint.parentConversationId ?? "",
    ...(hint.agentName ? { agentName: hint.agentName } : {}),
    ...(hint.taskTitle ? { taskTitle: hint.taskTitle } : {}),
  };
}

function decodeInput(summary: SessionSummary, raw: LiveConversationRaw): MineSessionInput {
  const parsedTs = summary.lastModifiedTime ? Date.parse(summary.lastModifiedTime) : NaN;
  const { analysis, toolSteps, breakdown, subagentType, taskTitle } = decodeSessionWithBreakdown(
    summary.conversationId, raw, Number.isFinite(parsedTs) ? parsedTs : raw.fileMtimeMs, summary.title,
  );
  return {
    summary, analysis, toolSteps, contextBreakdown: breakdown,
    startedAtMs: raw.stepWindowStats?.startedAtMs ?? null, endedAtMs: raw.stepWindowStats?.endedAtMs ?? null,
    stepErrorCount: raw.stepWindowStats?.stepErrorCount ?? 0,
    subagentType: subagentType ?? summary.agentName ?? null, taskTitle: summary.taskTitle ?? taskTitle ?? null,
  };
}

function contentTypeForMode(mode: BundleSaveMode): string {
  if (mode === "zip") return "application/zip";
  if (mode === "json") return "application/json; charset=utf-8";
  if (mode === "dir") return "application/octet-stream";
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
 * Read-only Sidecar bundle service powered by `node:sqlite` WAL snapshots.
 * Disk writes occur exclusively via `saveBundleToDisk` outside `protectedDirs`.
 */
export class BundleApiService {
  private readonly deps: BundleApiDeps;
  private readonly protectedDirs: readonly string[];

  constructor(
    private readonly conversationsDir: string,
    private readonly summariesDbPath: string,
    private readonly snapDir?: string,
    deps?: Partial<BundleApiDeps>,
    protectedDirs?: readonly string[],
  ) {
    this.deps = {
      statDbSignature: deps?.statDbSignature ?? statDbSignatureNode,
      listAllConversations: deps?.listAllConversations ?? listAllConversationsNode,
      loadConversationLive: deps?.loadConversationLive ?? loadConversationLiveNode,
      loadSummaryHints: deps?.loadSummaryHints ?? loadSummaryHintsNode,
      loadChildSessionSummaries: deps?.loadChildSessionSummaries ?? loadChildSessionSummariesNode,
    };
    const fallbackProtected = [dirname(this.conversationsDir), this.conversationsDir];
    this.protectedDirs = [...new Set([...(protectedDirs ?? fallbackProtected)])];
  }

  getProtectedDirs(): readonly string[] {
    return this.protectedDirs;
  }

  private collectSummaries(): {
    allSummaries: SessionSummary[];
    byId: Map<string, SessionSummary>;
    childrenByParent: Map<string, string[]>;
  } {
    const hints = this.deps.loadSummaryHints(this.summariesDbPath, this.snapDir);
    const byId = new Map<string, SessionSummary>();
    const childrenByParent = new Map<string, string[]>();
    const addEdge = (parentId: string, childId: string): void => {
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
      if (summary.parentConversationId) addEdge(summary.parentConversationId, summary.conversationId);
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
    const qLower = query.toLowerCase();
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
    return raw ? decodeInput(summary, raw) : null;
  }

  buildBundlePayload(
    req: BundleApiRequest,
    inspectorVersion = "dev",
    options?: { allowDir?: boolean },
  ): BuiltBundlePayload | BundleErrorPayload {
    const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
    if (!sessionId) return { status: 400, error: "Query parameter 'sessionId' is required" };

    const allowDir = Boolean(options?.allowDir);
    const mode = parseMode(typeof req.mode === "string" ? req.mode : undefined, allowDir);
    if (!mode) {
      const expected = allowDir ? "md, zip, json, or dir" : "md, zip, or json";
      return { status: 400, error: `Invalid 'mode' value: "${String(req.mode)}". Expected ${expected}` };
    }

    const compact = parseTruthyFlag(req.compact);
    const noClimb = parseTruthyFlag(req.noClimb);
    const { allSummaries, byId, childrenByParent } = this.collectSummaries();
    const targetSummary = this.resolveTargetSummary(sessionId, allSummaries, byId);
    if (!targetSummary) return { status: 404, error: `Session not found: ${sessionId}` };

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
        // Skip transiently unreadable descendant DBs without aborting export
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
    const filename = mode === "dir" ? baseName : `${baseName}.${mode}`;
    const contentType = contentTypeForMode(mode);
    let bytes: Uint8Array;
    let files: RenderedBundleFile[] | undefined;

    if (mode === "dir") {
      files = buildBundleFiles(doc);
      bytes = new Uint8Array(0);
    } else if (mode === "zip") {
      files = buildBundleFiles(doc);
      bytes = createZipArchive(files.map((f) => ({ name: f.name, content: f.content })));
    } else if (mode === "json") {
      bytes = encoder.encode(stringifyBundleDocument(doc));
    } else {
      bytes = encoder.encode(renderSingleFileMarkdown(doc));
    }

    return {
      status: 200,
      mode,
      baseName,
      filename,
      contentType,
      rootSessionId: doc.meta.rootSessionId,
      rootShortId: doc.meta.rootShortId,
      requestedSessionId: doc.meta.requestedSessionId,
      climbedToParent: doc.meta.climbedToParent,
      totalSessions: doc.meta.totalSessions,
      compact,
      bytes,
      ...(files ? { files } : {}),
      headers: buildHeaders(filename, contentType, doc.meta.rootSessionId, doc.meta.totalSessions),
    };
  }
}

/** Standard Fetch `GET /api/bundle?sessionId=...&mode=md|zip|json&compact=1&noClimb=1` handler. */
export function handleBundleHttpRequest(
  request: Request | URL | string,
  service: BundleApiService,
  inspectorVersion = "dev",
): Response {
  const url =
    request instanceof URL
      ? request
      : new URL(typeof request === "string" ? request : request.url, "http://localhost");
  const p = url.searchParams;
  const result = service.buildBundlePayload(
    {
      sessionId: p.get("sessionId") ?? undefined,
      mode: p.get("mode") ?? undefined,
      compact: p.get("compact") ?? undefined,
      noClimb: p.get("noClimb") ?? undefined,
    },
    inspectorVersion,
  );
  if (result.status !== 200) {
    return new Response(JSON.stringify({ error: result.error }), {
      status: result.status,
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  const bodyBytes = new Uint8Array(result.bytes.byteLength);
  bodyBytes.set(result.bytes);
  return new Response(bodyBytes, { status: 200, headers: result.headers });
}

/** JSON-RPC adapter for `SidecarApp.api("/api/bundle", ...)` supporting `defaultDir`, `save`, and `copy`. */
export function handleBundleApiRequest(
  data: BundleApiRequest | undefined,
  service: BundleApiService,
  inspectorVersion = "dev",
  dirOptions?: TargetDirOptions,
): SidecarBundleApiResponse {
  const req = data ?? {};
  const action = typeof req.action === "string" ? req.action.trim() : "copy";

  if (action === "defaultDir") {
    try {
      const def = resolveDefaultExportDir(service.getProtectedDirs(), dirOptions);
      return { ok: true, status: 200, action: "defaultDir", defaultDir: def.dir, source: def.source };
    } catch (err) {
      return { ok: false, status: 400, error: err instanceof Error ? err.message : "No writable export folder found" };
    }
  }

  if (action === "save") {
    const dirCheck = validateTargetDir(req.outputDir, service.getProtectedDirs(), dirOptions);
    if (!dirCheck.ok) return { ok: false, status: dirCheck.status, error: dirCheck.error };

    const built = service.buildBundlePayload(req, inspectorVersion, { allowDir: true });
    if (built.status !== 200) return { ok: false, status: built.status, error: built.error };

    try {
      const saved = saveBundleToDisk({
        targetDir: dirCheck.dir,
        defaultSource: dirCheck.source === "custom" ? undefined : dirCheck.source,
        baseName: built.baseName,
        mode: built.mode,
        filename: built.filename,
        bytes: built.bytes,
        files: built.files,
        protectedDirs: service.getProtectedDirs(),
      });
      return {
        ok: true, status: 200, action: "save", mode: built.mode,
        savedPath: saved.savedPath, filename: saved.filename, bytes: saved.bytes,
        fileCount: saved.fileCount, sessions: built.totalSessions,
        rootSessionId: built.rootSessionId, rootShortId: built.rootShortId,
        climbedToParent: built.climbedToParent, targetDir: saved.targetDir,
        ...(saved.defaultSource ? { defaultSource: saved.defaultSource } : {}),
      };
    } catch (err) {
      return { ok: false, status: 500, error: err instanceof Error ? err.message : "Failed to save bundle" };
    }
  }

  if (action !== "copy" && action !== "") {
    return { ok: false, status: 400, error: `Invalid 'action' value: "${action}". Expected defaultDir, save, or copy` };
  }

  const result = service.buildBundlePayload(req, inspectorVersion);
  if (result.status !== 200) return { ok: false, status: result.status, error: result.error };
  const mode = result.mode as BundleExportMode;
  const isBinary = mode === "zip";
  return {
    ok: true, status: 200, action: "copy", mode, filename: result.filename,
    contentType: result.contentType, rootSessionId: result.rootSessionId, rootShortId: result.rootShortId,
    requestedSessionId: result.requestedSessionId, climbedToParent: result.climbedToParent,
    totalSessions: result.totalSessions, compact: result.compact, byteLength: result.bytes.byteLength,
    encoding: isBinary ? "base64" : "utf8",
    body: isBinary ? Buffer.from(result.bytes).toString("base64") : decoder.decode(result.bytes),
    headers: result.headers,
  };
}
