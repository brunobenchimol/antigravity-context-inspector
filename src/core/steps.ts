import {
  extractReadArgsMeta,
  mergeReadRangeMeta,
  parseReadResultMeta,
  type ReadRangeMeta,
} from "./file-read-intervals.ts";
import {
  decodeMessage,
  decodeTimestampMs,
  getBytes,
  getString,
  getVarint,
} from "./protobuf.ts";

export interface ToolStepRecord {
  stepIdx: number;
  stepType: number;
  status: number;
  hasError: boolean;
  isError?: boolean;
  callId: string;
  toolName: string;
  target: string;
  targetPath?: string;
  commandLine?: string;
  argsBytes: number;
  resultBytes: number;
  payloadBytes: number;
  spilledToDisk: boolean;
  createdAtMs: number | null;
  completedAtMs: number | null;
  genIdxRef: number | null;
  readRange?: ReadRangeMeta;
}

export type ParsedStep = ToolStepRecord;

const PATH_KEYS = new Set(["Path", "path", "AbsolutePath", "TargetFile"]);
const TARGET_KEYS = [
  "Path",
  "path",
  "AbsolutePath",
  "TargetFile",
  "CommandLine",
  "Query",
  "ToolName",
  "ServerName",
] as const;
const RUN_CMD_EXIT_ERR_RE = /^Command exited with code ([1-9]\d*)\b/i;
const FILE_READ_TOOLS = new Set(["read_file", "view_file"]);

function extractArgsFields(
  toolName: string,
  argsJson: string,
): { target: string; targetPath?: string; commandLine?: string } {
  if (!argsJson) return { target: toolName };
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown>;
    let targetPath: string | undefined;
    for (const key of PATH_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.length > 0) {
        targetPath = val;
        break;
      }
    }

    const rawCmd = parsed.CommandLine ?? parsed.commandLine;
    const commandLine = typeof rawCmd === "string" && rawCmd.length > 0 ? rawCmd : undefined;

    let target = toolName;
    for (const key of TARGET_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.length > 0) {
        target = PATH_KEYS.has(key) ? val : val.length > 120 ? `${val.slice(0, 117)}...` : val;
        break;
      }
    }

    return {
      target,
      ...(targetPath !== undefined ? { targetPath } : {}),
      ...(commandLine !== undefined ? { commandLine } : {}),
    };
  } catch {
    // Argumentos parciais ou não-JSON não devem quebrar a auditoria
  }
  return { target: toolName };
}

function isRunCommandNonZeroExit(toolName: string, resultTextBytes: Uint8Array | null | undefined): boolean {
  if (toolName !== "run_command" || !resultTextBytes || resultTextBytes.length === 0) return false;
  const head = new TextDecoder().decode(resultTextBytes.subarray(0, 48));
  return RUN_CMD_EXIT_ERR_RE.test(head);
}

export function parseToolStep(
  stepIdx: number,
  stepType: number,
  status: number,
  hasError: boolean,
  payload: Uint8Array | null,
): ToolStepRecord | null {
  if (stepType !== 132 || !payload || payload.length === 0) return null;

  const root = decodeMessage(payload);
  const metaBytes = getBytes(root, 5);
  const meta = metaBytes ? decodeMessage(metaBytes) : [];

  const callBytes = getBytes(meta, 4);
  const call = callBytes ? decodeMessage(callBytes) : [];
  const callId = getString(call, 1);
  const toolName = getString(call, 2) || "unknown";
  const argsJson = getString(call, 3);

  const refBytes = getBytes(meta, 20);
  const ref = refBytes ? decodeMessage(refBytes) : [];
  const genIdxRaw = getVarint(ref, 3);

  const execBytes = getBytes(root, 140);
  const exec = execBytes ? decodeMessage(execBytes) : [];
  const resBytes = getBytes(exec, 2);
  const res = resBytes ? decodeMessage(resBytes) : [];
  const resultTextBytes = getBytes(res, 1);
  const artifactUri = getString(res, 7);

  const fields = extractArgsFields(toolName, argsJson);
  const isError = hasError || status === 4 || status === 7 || isRunCommandNonZeroExit(toolName, resultTextBytes);
  let readRange: ReadRangeMeta | undefined;
  if (FILE_READ_TOOLS.has(toolName)) {
    const argsMeta = extractReadArgsMeta(argsJson);
    const resultText =
      resultTextBytes && resultTextBytes.length > 0
        ? new TextDecoder("utf-8", { fatal: false }).decode(resultTextBytes)
        : "";
    readRange = mergeReadRangeMeta(argsMeta, resultText ? parseReadResultMeta(resultText) : null);
  }

  return {
    stepIdx,
    stepType,
    status,
    hasError,
    isError,
    callId,
    toolName,
    target: fields.target,
    ...(fields.targetPath !== undefined ? { targetPath: fields.targetPath } : {}),
    ...(fields.commandLine !== undefined ? { commandLine: fields.commandLine } : {}),
    argsBytes: new TextEncoder().encode(argsJson).length,
    resultBytes: resultTextBytes ? resultTextBytes.length : 0,
    payloadBytes: payload.length,
    spilledToDisk: artifactUri.length > 0,
    createdAtMs: decodeTimestampMs(getBytes(meta, 1)),
    completedAtMs: decodeTimestampMs(getBytes(meta, 8)),
    genIdxRef: genIdxRaw > 0 || refBytes ? genIdxRaw : null,
    ...(readRange !== undefined ? { readRange } : {}),
  };
}

export interface StepWindowStats {
  startedAtMs: number | null;
  endedAtMs: number | null;
  stepErrorCount: number;
}

export interface StepRowEnvelopeInput {
  stepType: number;
  status: number;
  hasError: boolean;
  payload: Uint8Array | null;
  toolStep?: ToolStepRecord | null;
}

const STEP_TYPE_ERROR = 17;

/** Extrai janela temporal e contagem de erros considerando todos os steps (incluindo prompts, respostas e erros). */
export function extractStepWindowStats(rows: readonly StepRowEnvelopeInput[]): StepWindowStats {
  let startedAtMs: number | null = null;
  let endedAtMs: number | null = null;
  let stepErrorCount = 0;

  for (const r of rows) {
    let createdAtMs = r.toolStep?.createdAtMs ?? null;
    let completedAtMs = r.toolStep?.completedAtMs ?? null;

    if ((createdAtMs === null || completedAtMs === null) && r.payload && r.payload.length > 0) {
      const root = decodeMessage(r.payload);
      const metaBytes = getBytes(root, 5);
      if (metaBytes) {
        const meta = decodeMessage(metaBytes);
        createdAtMs ??= decodeTimestampMs(getBytes(meta, 1));
        completedAtMs ??= decodeTimestampMs(getBytes(meta, 8));
      }
    }

    for (const ts of [createdAtMs, completedAtMs]) {
      if (ts !== null && Number.isFinite(ts) && ts > 0) {
        if (startedAtMs === null || ts < startedAtMs) startedAtMs = ts;
        if (endedAtMs === null || ts > endedAtMs) endedAtMs = ts;
      }
    }

    if (r.toolStep) {
      if (r.toolStep.isError ?? (r.toolStep.hasError || r.toolStep.status === 4 || r.toolStep.status === 7)) {
        stepErrorCount += 1;
      }
    } else if (r.stepType === STEP_TYPE_ERROR || r.hasError || r.status === 4 || r.status === 7) {
      stepErrorCount += 1;
    }
  }

  return { startedAtMs, endedAtMs, stepErrorCount };
}
