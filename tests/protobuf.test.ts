import { describe, expect, test } from "bun:test";
import { decodeMessage, decodePackedVarints, getString, getVarint, readVarint } from "../src/core/protobuf.ts";

function encodeVarint(val: bigint): number[] {
  const out: number[] = [];
  let v = val;
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function encodeFieldVarint(field: number, val: bigint): number[] {
  return [...encodeVarint(BigInt(field << 3)), ...encodeVarint(val)];
}

function encodeFieldString(field: number, str: string): number[] {
  const bytes = new TextEncoder().encode(str);
  return [...encodeVarint(BigInt((field << 3) | 2)), ...encodeVarint(BigInt(bytes.length)), ...bytes];
}

describe("protobuf wire decoder", () => {
  test("lê varint de 64 bits (uint64 max) sem overflow", () => {
    const maxU64 = 18446744073709551615n;
    const encoded = new Uint8Array(encodeVarint(maxU64));
    const [decoded, pos] = readVarint(encoded, 0);
    expect(decoded).toBe(maxU64);
    expect(pos).toBe(encoded.length);
  });

  test("decodifica mensagem mista (varint + string) e packed varints", () => {
    const payload = new Uint8Array([
      ...encodeFieldVarint(2, 117124n),
      ...encodeFieldString(19, "gemini-4-neon"),
    ]);
    const fields = decodeMessage(payload);
    expect(getVarint(fields, 2)).toBe(117124);
    expect(getString(fields, 19)).toBe("gemini-4-neon");

    const packed = new Uint8Array([...encodeVarint(1n), ...encodeVarint(2n), ...encodeVarint(139n)]);
    expect(decodePackedVarints(packed)).toEqual([1, 2, 139]);
  });
});