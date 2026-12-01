import {
  decodeDurationMs,
  decodeMessage,
  decodePackedVarints,
  getBytes,
  getString,
  getVarint,
} from "./protobuf.ts";

export interface GenTurnTelemetry {
  genIdx: number;
  stepIndices: number[];
  modelId: string;
  modelLabel: string;
  freshInputTokens: number;
  cacheReadTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  thinkingTokens: number;
  replyTokens: number;
  estimatedContextTokens: number;
  contextLimitTokens: number;
  latencyMs: number;
  ttftMs: number;
}

export function parseGenMetadata(genIdx: number, blob: Uint8Array): GenTurnTelemetry {
  const root = decodeMessage(blob);
  const f2 = getBytes(root, 2);
  const stepIndices = f2 ? decodePackedVarints(f2) : [];

  const innerBytes = getBytes(root, 1);
  const inner = innerBytes ? decodeMessage(innerBytes) : [];

  const usageBytes = getBytes(inner, 4);
  const usage = usageBytes ? decodeMessage(usageBytes) : [];

  const freshInputTokens = getVarint(usage, 2);
  const cacheReadTokens = getVarint(usage, 5);
  const totalOutputTokens = getVarint(usage, 3);
  const thinkingTokens = getVarint(usage, 9);
  const replyTokens = getVarint(usage, 10);

  const ctxOuterBytes = getBytes(inner, 9);
  const ctxOuter = ctxOuterBytes ? decodeMessage(ctxOuterBytes) : [];
  const ctxInnerBytes = getBytes(ctxOuter, 10);
  const ctxInner = ctxInnerBytes ? decodeMessage(ctxInnerBytes) : [];

  return {
    genIdx,
    stepIndices,
    modelId: getString(inner, 19) || "unknown",
    modelLabel: getString(inner, 21) || getString(inner, 19) || "unknown",
    freshInputTokens,
    cacheReadTokens,
    totalInputTokens: freshInputTokens + cacheReadTokens,
    totalOutputTokens,
    thinkingTokens,
    replyTokens,
    estimatedContextTokens: getVarint(ctxInner, 1),
    contextLimitTokens: getVarint(ctxInner, 4),
    latencyMs: decodeDurationMs(getBytes(inner, 11)),
    ttftMs: decodeDurationMs(getBytes(inner, 12)),
  };
}