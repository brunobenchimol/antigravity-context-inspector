export type WireField =
  | { field: number; wireType: 0; value: bigint }
  | { field: number; wireType: 1 | 5; value: bigint }
  | { field: number; wireType: 2; value: Uint8Array };

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export function readVarint(buf: Uint8Array, offset: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let pos = offset;

  while (pos < buf.length) {
    const byte = buf[pos++]!;
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 70n) throw new Error("Invalid varint: exceeds 64 bits");
  }
  throw new Error("Truncated varint");
}

export function decodeMessage(buf: Uint8Array): WireField[] {
  const fields: WireField[] = [];
  let pos = 0;

  while (pos < buf.length) {
    const [tag, nextPos] = readVarint(buf, pos);
    pos = nextPos;
    const field = Number(tag >> 3n);
    const wireType = Number(tag & 7n);
    if (field <= 0) break;

    if (wireType === 0) {
      const [value, p] = readVarint(buf, pos);
      pos = p;
      fields.push({ field, wireType: 0, value });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) break;
      const view = new DataView(buf.buffer, buf.byteOffset + pos, 8);
      fields.push({ field, wireType: 1, value: view.getBigUint64(0, true) });
      pos += 8;
    } else if (wireType === 2) {
      const [lenBig, p] = readVarint(buf, pos);
      const len = Number(lenBig);
      pos = p;
      if (pos + len > buf.length) break;
      fields.push({ field, wireType: 2, value: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) break;
      const view = new DataView(buf.buffer, buf.byteOffset + pos, 4);
      fields.push({ field, wireType: 5, value: BigInt(view.getUint32(0, true)) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

export function decodePackedVarints(buf: Uint8Array): number[] {
  const out: number[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const [val, next] = readVarint(buf, pos);
    out.push(Number(val));
    pos = next;
  }
  return out;
}

export function getVarint(fields: WireField[], num: number): number {
  const hit = fields.find((f) => f.field === num && f.wireType === 0);
  return hit ? Number(hit.value) : 0;
}

export function getBytes(fields: WireField[], num: number): Uint8Array | undefined {
  const hit = fields.find((f) => f.field === num && f.wireType === 2);
  return hit?.wireType === 2 ? hit.value : undefined;
}

export function getString(fields: WireField[], num: number): string {
  const bytes = getBytes(fields, num);
  return bytes ? textDecoder.decode(bytes) : "";
}

export function decodeTimestampMs(buf: Uint8Array | undefined): number | null {
  if (!buf || buf.length === 0) return null;
  const f = decodeMessage(buf);
  const sec = getVarint(f, 1);
  const nanos = getVarint(f, 2);
  return sec > 0 ? sec * 1000 + Math.floor(nanos / 1_000_000) : null;
}

export function decodeDurationMs(buf: Uint8Array | undefined): number {
  if (!buf || buf.length === 0) return 0;
  const f = decodeMessage(buf);
  return getVarint(f, 1) * 1000 + Math.floor(getVarint(f, 2) / 1_000_000);
}