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
  callId: string;
  toolName: string;
  target: string;
  argsBytes: number;
  resultBytes: number;
  payloadBytes: number;
  spilledToDisk: boolean;
  createdAtMs: number | null;
  completedAtMs: number | null;
  genIdxRef: number | null;
}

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

function extractTarget(toolName: string, argsJson: string): string {
  if (!argsJson) return "";
  try {
    const parsed = JSON.parse(argsJson) as Record<string, unknown>;
    for (const key of TARGET_KEYS) {
      const val = parsed[key];
      if (typeof val === "string" && val.length > 0) {
        if (PATH_KEYS.has(key)) return val;
        return val.length > 120 ? `${val.slice(0, 117)}...` : val;
      }
    }
  } catch {
    // Argumentos parciais ou não-JSON não devem quebrar a auditoria
  }
  return toolName;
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

  return {
    stepIdx,
    stepType,
    status,
    hasError,
    callId,
    toolName,
    target: extractTarget(toolName, argsJson),
    argsBytes: new TextEncoder().encode(argsJson).length,
    resultBytes: resultTextBytes ? resultTextBytes.length : 0,
    payloadBytes: payload.length,
    spilledToDisk: artifactUri.length > 0,
    createdAtMs: decodeTimestampMs(getBytes(meta, 1)),
    completedAtMs: decodeTimestampMs(getBytes(meta, 8)),
    genIdxRef: genIdxRaw > 0 || refBytes ? genIdxRaw : null,
  };
}
