import type { SnapshotMessage } from "./g-snapshot.ts";
import type { ToolStepRecord } from "./steps.ts";

export type DynamicCategoryName =
  | "File Reads (Unique)"
  | "File Reads (Duplicate)"
  | "File Writes / Edits"
  | "Command Outputs"
  | "MCP & Other Tools"
  | "Conversation & Summary"
  | "Protocol & Signatures"
  | "Residual / Unattributed";

export interface ContextStepRef {
  stepIdx: number;
  stepType: number;
  toolStep: ToolStepRecord | null;
}

export interface DynamicBucketAcc {
  rawTokens: number;
  count: number;
}

export interface ReadPathAcc {
  displayPath: string;
  reads: number;
  duplicateReads: number;
  rawDuplicateTokens: number;
}

export interface DynamicWalkState {
  buckets: Map<DynamicCategoryName, DynamicBucketAcc>;
  seenReads: Map<string, ReadPathAcc>;
  callReadState: Map<string, { normalizedPath: string; isDuplicate: boolean }>;
  callToolName: Map<string, string>;
}

const BYTES_PER_TOKEN = 3.3;
const PATH_KEYS = ["Path", "path", "AbsolutePath", "TargetFile"] as const;
const FILE_READ_TOOLS = new Set(["read_file", "view_file"]);
const FILE_WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
]);
const COMMAND_TOOLS = new Set(["run_command"]);

export function normalizeReadPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^file:\/\/\//i, "").replace(/\\/g, "/");
  const collapsed = trimmed.replace(/\/{2,}/g, "/");
  if (/^[a-zA-Z]:\//.test(collapsed)) {
    return collapsed[0]!.toLowerCase() + collapsed.slice(1);
  }
  return collapsed;
}

function extractPathFromArgsJson(argsJson: string): string {
  if (!argsJson) return "";
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown>;
    for (const key of PATH_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim().length > 0) return val.trim();
    }
  } catch {
    // Ignore malformed JSON in partial tool args
  }
  return "";
}

function classifyNonReadTool(toolName: string): DynamicCategoryName {
  if (FILE_WRITE_TOOLS.has(toolName)) return "File Writes / Edits";
  if (COMMAND_TOOLS.has(toolName)) return "Command Outputs";
  return "MCP & Other Tools";
}

/** Alocação inteira conservativa (método de Hamilton / maior resto). */
export function apportionIntegers(weights: number[], total: number): number[] {
  if (weights.length === 0) return [];
  const target = Math.max(0, Math.round(total));
  const sumWeights = weights.reduce((a, b) => a + Math.max(0, b), 0);
  if (sumWeights <= 0 || target === 0) return weights.map(() => 0);

  const exact = weights.map((w) => (Math.max(0, w) * target) / sumWeights);
  const floors = exact.map((v) => Math.floor(v));
  let remainder = target - floors.reduce((a, b) => a + b, 0);

  const ranked = exact
    .map((v, idx) => ({ idx, frac: v - floors[idx]! }))
    .sort((a, b) => b.frac - a.frac);

  for (let i = 0; i < ranked.length && remainder > 0; i++) {
    floors[ranked[i]!.idx]! += 1;
    remainder -= 1;
  }
  return floors;
}

function createWalkState(): DynamicWalkState {
  return {
    buckets: new Map(),
    seenReads: new Map(),
    callReadState: new Map(),
    callToolName: new Map(),
  };
}

export function addWalkBucket(
  state: DynamicWalkState,
  category: DynamicCategoryName,
  tokens: number,
  countDelta = 0,
): void {
  if (tokens <= 0 && countDelta <= 0) return;
  const entry = state.buckets.get(category) ?? { rawTokens: 0, count: 0 };
  entry.rawTokens += Math.max(0, tokens);
  entry.count += countDelta;
  state.buckets.set(category, entry);
}

function registerFileRead(
  state: DynamicWalkState,
  callId: string,
  rawPath: string,
): { normalizedPath: string; isDuplicate: boolean } {
  const normalizedPath = rawPath ? normalizeReadPath(rawPath) : "";
  if (!normalizedPath) return { normalizedPath: "", isDuplicate: false };

  const existing = state.seenReads.get(normalizedPath);
  if (!existing) {
    state.seenReads.set(normalizedPath, {
      displayPath: rawPath.trim(),
      reads: 1,
      duplicateReads: 0,
      rawDuplicateTokens: 0,
    });
    if (callId) state.callReadState.set(callId, { normalizedPath, isDuplicate: false });
    return { normalizedPath, isDuplicate: false };
  }

  existing.reads += 1;
  existing.duplicateReads += 1;
  if (callId) state.callReadState.set(callId, { normalizedPath, isDuplicate: true });
  return { normalizedPath, isDuplicate: true };
}

function attributeRole2Message(
  msg: SnapshotMessage,
  msgTokens: number,
  state: DynamicWalkState,
  toolByCallId: Map<string, ToolStepRecord>,
  toolByStepIdx: Map<number, ToolStepRecord>,
): void {
  interface Part {
    category: DynamicCategoryName;
    weight: number;
    dupPath: string;
    countDelta: number;
  }

  const parts: Part[] = [];
  if (msg.textBytes > 0) {
    parts.push({ category: "Conversation & Summary", weight: msg.textBytes, dupPath: "", countDelta: 1 });
  }

  let toolBytesSum = 0;
  let sigBytesSum = 0;

  for (const tc of msg.toolCalls) {
    const step = (tc.callId ? toolByCallId.get(tc.callId) : undefined) ?? toolByStepIdx.get(msg.stepIdx);
    const toolName = tc.toolName || step?.toolName || "unknown";
    if (tc.callId && toolName) state.callToolName.set(tc.callId, toolName);

    let category: DynamicCategoryName;
    let dupPath = "";
    if (FILE_READ_TOOLS.has(toolName)) {
      const rawPath = extractPathFromArgsJson(tc.argsJson) || step?.target || "";
      const readInfo = registerFileRead(state, tc.callId, rawPath);
      category = readInfo.isDuplicate ? "File Reads (Duplicate)" : "File Reads (Unique)";
      if (readInfo.isDuplicate) dupPath = readInfo.normalizedPath;
    } else {
      category = classifyNonReadTool(toolName);
    }

    toolBytesSum += tc.argsBytes;
    parts.push({ category, weight: Math.max(1, tc.argsBytes + toolName.length), dupPath, countDelta: 0 });

    if (tc.thoughtSignatureBytes > 0) {
      sigBytesSum += tc.thoughtSignatureBytes;
      parts.push({
        category: "Protocol & Signatures",
        weight: tc.thoughtSignatureBytes,
        dupPath: "",
        countDelta: 0,
      });
    }
  }

  const envelopeBytes = Math.max(
    0,
    msg.rawBytes - msg.textBytes - toolBytesSum - sigBytesSum - msg.thinkingBytes,
  );
  const protocolBytes = msg.thinkingBytes + envelopeBytes;
  if (protocolBytes > 0 || parts.length === 0) {
    parts.push({ category: "Protocol & Signatures", weight: Math.max(1, protocolBytes), dupPath: "", countDelta: 1 });
  }

  const allocated = apportionIntegers(parts.map((p) => p.weight), msgTokens);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const tok = allocated[i] ?? 0;
    addWalkBucket(state, p.category, tok, p.countDelta);
    if (p.dupPath && tok > 0) {
      const acc = state.seenReads.get(p.dupPath);
      if (acc) acc.rawDuplicateTokens += tok;
    }
  }
}

export function attributeSnapshotMessages(
  messages: SnapshotMessage[],
  steps: ContextStepRef[],
): DynamicWalkState {
  const state = createWalkState();
  const stepTypeByIdx = new Map<number, number>();
  const toolByStepIdx = new Map<number, ToolStepRecord>();
  const toolByCallId = new Map<string, ToolStepRecord>();

  for (const s of steps) {
    stepTypeByIdx.set(s.stepIdx, s.stepType);
    if (s.toolStep) {
      toolByStepIdx.set(s.stepIdx, s.toolStep);
      if (s.toolStep.callId) toolByCallId.set(s.toolStep.callId, s.toolStep);
    }
  }

  for (const m of messages) {
    const msgTokens = m.tokens > 0 ? m.tokens : Math.max(1, Math.round(m.rawBytes / BYTES_PER_TOKEN));
    if (m.role === 1) {
      addWalkBucket(state, "Conversation & Summary", msgTokens, 1);
    } else if (m.role === 2) {
      attributeRole2Message(m, msgTokens, state, toolByCallId, toolByStepIdx);
    } else if (m.role === 4) {
      const step = (m.callId ? toolByCallId.get(m.callId) : undefined) ?? toolByStepIdx.get(m.stepIdx);
      const toolName = step?.toolName || (m.callId ? state.callToolName.get(m.callId) : undefined) || "unknown";

      if (FILE_READ_TOOLS.has(toolName)) {
        const cached = m.callId ? state.callReadState.get(m.callId) : undefined;
        const readInfo = cached ?? registerFileRead(state, m.callId, step?.target || "");
        const category: DynamicCategoryName = readInfo.isDuplicate
          ? "File Reads (Duplicate)"
          : "File Reads (Unique)";
        addWalkBucket(state, category, msgTokens, 1);
        if (readInfo.isDuplicate && readInfo.normalizedPath) {
          const acc = state.seenReads.get(readInfo.normalizedPath);
          if (acc) acc.rawDuplicateTokens += msgTokens;
        }
      } else {
        addWalkBucket(state, classifyNonReadTool(toolName), msgTokens, 1);
      }
    } else {
      const stepType = stepTypeByIdx.get(m.stepIdx);
      addWalkBucket(state, stepType === 101 ? "Conversation & Summary" : "Protocol & Signatures", msgTokens, 1);
    }
  }

  return state;
}

export function reconstructDynamicFromSteps(steps: ContextStepRef[]): DynamicWalkState {
  const state = createWalkState();
  const sorted = [...steps].sort((a, b) => a.stepIdx - b.stepIdx);

  for (const s of sorted) {
    const ts = s.toolStep;
    if (!ts) continue;
    const estTokens = Math.max(1, Math.round((ts.argsBytes + ts.resultBytes) / BYTES_PER_TOKEN));

    if (FILE_READ_TOOLS.has(ts.toolName)) {
      const readInfo = registerFileRead(state, ts.callId, ts.target);
      const category: DynamicCategoryName = readInfo.isDuplicate
        ? "File Reads (Duplicate)"
        : "File Reads (Unique)";
      addWalkBucket(state, category, estTokens, 1);
      if (readInfo.isDuplicate && readInfo.normalizedPath) {
        const acc = state.seenReads.get(readInfo.normalizedPath);
        if (acc) acc.rawDuplicateTokens += estTokens;
      }
    } else {
      addWalkBucket(state, classifyNonReadTool(ts.toolName), estTokens, 1);
    }
  }

  return state;
}
