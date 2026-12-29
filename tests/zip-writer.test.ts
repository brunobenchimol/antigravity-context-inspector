import { describe, expect, it } from "bun:test";
import { inflateRawSync } from "node:zlib";
import { computeCrc32, createZipArchive } from "../src/core/zip-writer.ts";

interface ParsedZipEntry {
  name: string;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  data: Uint8Array;
}

function parseZip(zipBytes: Uint8Array): ParsedZipEntry[] {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder();

  // Locate End of Central Directory (no comment -> last 22 bytes)
  const eocdOffset = zipBytes.byteLength - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  expect(centralDirOffset + centralDirSize).toBe(eocdOffset);

  const entries: ParsedZipEntry[] = [];
  let cdCursor = centralDirOffset;

  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(cdCursor, true)).toBe(0x02014b50);
    const flags = view.getUint16(cdCursor + 8, true);
    const method = view.getUint16(cdCursor + 10, true);
    const crc32 = view.getUint32(cdCursor + 16, true);
    const compressedSize = view.getUint32(cdCursor + 20, true);
    const uncompressedSize = view.getUint32(cdCursor + 24, true);
    const nameLen = view.getUint16(cdCursor + 28, true);
    const extraLen = view.getUint16(cdCursor + 30, true);
    const commentLen = view.getUint16(cdCursor + 32, true);
    const localOffset = view.getUint32(cdCursor + 42, true);

    const name = decoder.decode(zipBytes.subarray(cdCursor + 46, cdCursor + 46 + nameLen));
    cdCursor += 46 + nameLen + extraLen + commentLen;

    // Validate matching local file header
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localCrc = view.getUint32(localOffset + 14, true);
    const localCompSize = view.getUint32(localOffset + 18, true);
    const localRawSize = view.getUint32(localOffset + 22, true);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);

    expect(localFlags).toBe(flags);
    expect(localMethod).toBe(method);
    expect(localCrc).toBe(crc32);
    expect(localCompSize).toBe(compressedSize);
    expect(localRawSize).toBe(uncompressedSize);
    expect(localNameLen).toBe(nameLen);

    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compData = zipBytes.subarray(dataStart, dataStart + localCompSize);
    const data = method === 0 ? new Uint8Array(compData) : new Uint8Array(inflateRawSync(compData));

    entries.push({ name, flags, method, crc32, compressedSize, uncompressedSize, data });
  }

  return entries;
}

describe("zip-writer (zero-dep PKZIP)", () => {
  it("computes standard IEEE CRC-32", () => {
    const bytes = new TextEncoder().encode("123456789");
    expect(computeCrc32(bytes)).toBe(0xcbf43926);
    expect(computeCrc32(new Uint8Array(0))).toBe(0x00000000);
  });

  it("round-trips UTF-8 text, binary data, and empty entries accurately", () => {
    const decoder = new TextDecoder();
    const binaryPayload = new Uint8Array([0x00, 0x01, 0x02, 0x7f, 0x80, 0xfe, 0xff]);
    const textPayload = "Relatório forense — áéíóú ç ãõ\n".repeat(40);
    const utf8Name = "02-sub-abcdef12-análise-faixa-01.md";

    const zip = createZipArchive(
      [
        { name: "00-overview.md", content: textPayload },
        { name: utf8Name, content: "Conteúdo UTF-8 com símbolos: ≥ 5m · → · Δ" },
        { name: "empty.txt", content: "" },
        { name: "raw.bin", content: binaryPayload },
      ],
      new Date("2026-01-15T12:30:40Z"),
    );

    const parsed = parseZip(zip);
    expect(parsed.length).toBe(4);

    // Entry 0: deflated text
    expect(parsed[0]!.name).toBe("00-overview.md");
    expect(parsed[0]!.flags & 0x0800).toBe(0x0800);
    expect(parsed[0]!.method).toBe(8);
    expect(decoder.decode(parsed[0]!.data)).toBe(textPayload);
    expect(parsed[0]!.compressedSize).toBeLessThan(parsed[0]!.uncompressedSize);

    // Entry 1: UTF-8 filename preserved via flag 0x0800
    expect(parsed[1]!.name).toBe(utf8Name);
    expect(parsed[1]!.flags & 0x0800).toBe(0x0800);
    expect(decoder.decode(parsed[1]!.data)).toBe("Conteúdo UTF-8 com símbolos: ≥ 5m · → · Δ");

    // Entry 2: empty file stored with method 0
    expect(parsed[2]!.name).toBe("empty.txt");
    expect(parsed[2]!.method).toBe(0);
    expect(parsed[2]!.compressedSize).toBe(0);
    expect(parsed[2]!.uncompressedSize).toBe(0);
    expect(parsed[2]!.crc32).toBe(0);

    // Entry 3: binary exact match
    expect(parsed[3]!.name).toBe("raw.bin");
    expect(parsed[3]!.data).toEqual(binaryPayload);
  });

  it("handles empty archive cleanly", () => {
    const zip = createZipArchive([]);
    expect(zip.byteLength).toBe(22);
    expect(parseZip(zip)).toEqual([]);
  });
});
