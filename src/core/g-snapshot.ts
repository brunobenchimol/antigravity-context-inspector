import { parseReadResultMeta, type ReadResultMeta } from "./file-read-intervals.ts";
import { decodeMessage, getBytes, getString, getVarint, type WireField } from "./protobuf.ts";

export interface SnapshotContextCategory {
  id: number;
  name: string;
  tokens: number;
  itemsCount: number;
}

export interface SnapshotToolCall {
  callId: string;
  toolName: string;
  argsJson: string;
  argsBytes: number;
  thoughtSignatureBytes: number;
}

export interface SnapshotMessage {
  role: number;
  tokens: number;
  textBytes: number;
  thinkingBytes: number;
  callId: string;
  stepIdx: number;
  rawBytes: number;
  toolCalls: SnapshotToolCall[];
  readResultMeta?: ReadResultMeta;
}

export interface GenSnapshotPayload {
  totalInputTokens: number;
  estimatedContextTokens: number;
  contextLimitTokens: number;
  ctxCategories: SnapshotContextCategory[];
  messages: SnapshotMessage[];
  hasSnapshotData: boolean;
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });

function safeDecode(buf: Uint8Array | undefined): WireField[] {
  if (!buf || buf.length === 0) return [];
  try {
    return decodeMessage(buf);
  } catch {
    return [];
  }
}

function parseSnapshotToolCall(buf: Uint8Array): SnapshotToolCall {
  const tc = safeDecode(buf);
  const argsBytesObj = getBytes(tc, 3);
  const sigBytesObj = getBytes(tc, 7);
  return {
    callId: getString(tc, 1),
    toolName: getString(tc, 2),
    argsJson: argsBytesObj ? textDecoder.decode(argsBytesObj) : "",
    argsBytes: argsBytesObj?.length ?? 0,
    thoughtSignatureBytes: sigBytesObj?.length ?? 0,
  };
}

function parseSnapshotMessage(buf: Uint8Array): SnapshotMessage {
  const m = safeDecode(buf);
  const toolCalls: SnapshotToolCall[] = [];
  for (const sf of m) {
    if (sf.field === 6 && sf.wireType === 2) {
      toolCalls.push(parseSnapshotToolCall(sf.value));
    }
  }

  const role = getVarint(m, 2);
  const textBytesObj = getBytes(m, 3);
  const readResultMeta =
    role === 4 && textBytesObj && textBytesObj.length > 0
      ? parseReadResultMeta(textDecoder.decode(textBytesObj))
      : undefined;

  return {
    role,
    tokens: getVarint(m, 4),
    textBytes: textBytesObj?.length ?? 0,
    thinkingBytes: getBytes(m, 11)?.length ?? 0,
    callId: getString(m, 7),
    stepIdx: getVarint(m, 18),
    rawBytes: buf.length,
    toolCalls,
    ...(readResultMeta !== undefined ? { readResultMeta } : {}),
  };
}

function parseCtxCategories(ctxInner: WireField[]): SnapshotContextCategory[] {
  const f3Bytes = getBytes(ctxInner, 3);
  if (!f3Bytes) return [];
  const f3 = safeDecode(f3Bytes);
  const categories: SnapshotContextCategory[] = [];

  for (const field of f3) {
    if (field.field !== 1 || field.wireType !== 2) continue;
    const cat = safeDecode(field.value);
    const name = getString(cat, 1);
    if (!name) continue;
    const itemsCount = cat.filter((x) => x.field === 5 && x.wireType === 2).length;
    categories.push({
      id: getVarint(cat, 2),
      name,
      tokens: getVarint(cat, 4),
      itemsCount,
    });
  }

  return categories;
}

/**
 * Decodifica sob demanda o payload completo do último `gen_metadata` válido (`gN`),
 * extraindo categorias fixas (`ctxInner.f3`) e mensagens da janela ativa (`inner.f2`).
 */
export function parseGenSnapshot(blob: Uint8Array | null | undefined): GenSnapshotPayload {
  if (!blob || blob.length === 0) {
    return {
      totalInputTokens: 0,
      estimatedContextTokens: 0,
      contextLimitTokens: 0,
      ctxCategories: [],
      messages: [],
      hasSnapshotData: false,
    };
  }

  const root = safeDecode(blob);
  const inner = safeDecode(getBytes(root, 1));
  const usage = safeDecode(getBytes(inner, 4));
  const totalInputTokens = getVarint(usage, 2) + getVarint(usage, 5);

  const ctxOuter = safeDecode(getBytes(inner, 9));
  const ctxInner = safeDecode(getBytes(ctxOuter, 10));
  const estimatedContextTokens = getVarint(ctxInner, 1);
  const contextLimitTokens = getVarint(ctxInner, 4);
  const ctxCategories = parseCtxCategories(ctxInner);

  const messages: SnapshotMessage[] = [];
  for (const field of inner) {
    if (field.field === 2 && field.wireType === 2) {
      messages.push(parseSnapshotMessage(field.value));
    }
  }

  return {
    totalInputTokens,
    estimatedContextTokens,
    contextLimitTokens,
    ctxCategories,
    messages,
    hasSnapshotData: ctxCategories.length > 0 || messages.length > 0,
  };
}
