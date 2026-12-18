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
  modelEnum?: string;
  subagentType?: string;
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

function extractInnerMetadataTags(inner: ReturnType<typeof decodeMessage>): {
  modelEnum?: string;
  subagentType?: string;
} {
  let modelEnum: string | undefined;
  let subagentType: string | undefined;
  for (const field of inner) {
    if (field.field !== 20 || field.wireType !== 2) continue;
    const kv = decodeMessage(field.value);
    const key = getString(kv, 1);
    const val = getString(kv, 2);
    if (!val) continue;
    if (key === "model_enum") modelEnum = val;
    else if (key === "subagent_type") subagentType = val;
  }
  return {
    ...(modelEnum !== undefined ? { modelEnum } : {}),
    ...(subagentType !== undefined ? { subagentType } : {}),
  };
}

export function parseGenMetadata(genIdx: number, blob: Uint8Array): GenTurnTelemetry {
  const root = decodeMessage(blob);
  const f2 = getBytes(root, 2);
  const stepIndices = f2 ? decodePackedVarints(f2) : [];

  const innerBytes = getBytes(root, 1);
  const inner = innerBytes ? decodeMessage(innerBytes) : [];
  const tags = extractInnerMetadataTags(inner);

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

  const rawModelId = getString(inner, 19);
  const rawModelLabel = getString(inner, 21);

  return {
    genIdx,
    stepIndices,
    modelId: rawModelId || "unknown",
    modelLabel: rawModelLabel || rawModelId || "unknown",
    ...tags,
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