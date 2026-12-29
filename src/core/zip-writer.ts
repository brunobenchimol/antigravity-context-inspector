import { deflateRawSync } from "node:zlib";

export interface ZipEntryInput {
  name: string;
  content: string | Uint8Array;
  mtime?: Date;
}

const UTF8_FLAG = 0x0800;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = 20;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const SIG_LOCAL_FILE_HEADER = 0x04034b50;
const SIG_CENTRAL_DIR_HEADER = 0x02014b50;
const SIG_END_OF_CENTRAL_DIR = 0x06054b50;

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

const encoder = new TextEncoder();

/** Computes IEEE 802.3 CRC-32 checksum over raw bytes. */
export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    const idx = (crc ^ bytes[i]!) & 0xff;
    crc = (CRC32_TABLE[idx]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function normalizeEntryName(name: string): string {
  return name.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}

function toBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? encoder.encode(content) : content;
}

interface PreparedEntry {
  nameBytes: Uint8Array;
  rawSize: number;
  compressedBytes: Uint8Array;
  method: number;
  crc32: number;
  dosTime: number;
  dosDate: number;
  localHeaderOffset: number;
}

/**
 * Encodes an array of entries into a standard PKZIP archive using only
 * `node:zlib` (`deflateRawSync`) and a pure TypeScript CRC-32 table.
 */
export function createZipArchive(entries: readonly ZipEntryInput[], defaultMtime = new Date()): Uint8Array {
  const prepared: PreparedEntry[] = [];
  let localSectionSize = 0;
  let centralSectionSize = 0;

  for (const entry of entries) {
    const cleanName = normalizeEntryName(entry.name);
    const nameBytes = encoder.encode(cleanName);
    const rawBytes = toBytes(entry.content);
    const crc32 = computeCrc32(rawBytes);
    const isEmpty = rawBytes.byteLength === 0;
    const method = isEmpty ? METHOD_STORE : METHOD_DEFLATE;
    const compressedBytes = isEmpty
      ? new Uint8Array(0)
      : new Uint8Array(deflateRawSync(rawBytes, { level: 6 }));
    const { dosTime, dosDate } = encodeDosDateTime(entry.mtime ?? defaultMtime);

    prepared.push({
      nameBytes,
      rawSize: rawBytes.byteLength,
      compressedBytes,
      method,
      crc32,
      dosTime,
      dosDate,
      localHeaderOffset: localSectionSize,
    });

    localSectionSize += 30 + nameBytes.byteLength + compressedBytes.byteLength;
    centralSectionSize += 46 + nameBytes.byteLength;
  }

  const totalSize = localSectionSize + centralSectionSize + 22;
  const output = new Uint8Array(totalSize);
  const view = new DataView(output.buffer, output.byteOffset, output.byteLength);

  let offset = 0;
  for (const p of prepared) {
    // Local file header
    view.setUint32(offset, SIG_LOCAL_FILE_HEADER, true);
    view.setUint16(offset + 4, VERSION_NEEDED, true);
    view.setUint16(offset + 6, UTF8_FLAG, true);
    view.setUint16(offset + 8, p.method, true);
    view.setUint16(offset + 10, p.dosTime, true);
    view.setUint16(offset + 12, p.dosDate, true);
    view.setUint32(offset + 14, p.crc32, true);
    view.setUint32(offset + 18, p.compressedBytes.byteLength, true);
    view.setUint32(offset + 22, p.rawSize, true);
    view.setUint16(offset + 26, p.nameBytes.byteLength, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;

    output.set(p.nameBytes, offset);
    offset += p.nameBytes.byteLength;

    output.set(p.compressedBytes, offset);
    offset += p.compressedBytes.byteLength;
  }

  const centralDirOffset = offset;
  for (const p of prepared) {
    // Central directory file header
    view.setUint32(offset, SIG_CENTRAL_DIR_HEADER, true);
    view.setUint16(offset + 4, VERSION_MADE_BY, true);
    view.setUint16(offset + 6, VERSION_NEEDED, true);
    view.setUint16(offset + 8, UTF8_FLAG, true);
    view.setUint16(offset + 10, p.method, true);
    view.setUint16(offset + 12, p.dosTime, true);
    view.setUint16(offset + 14, p.dosDate, true);
    view.setUint32(offset + 16, p.crc32, true);
    view.setUint32(offset + 20, p.compressedBytes.byteLength, true);
    view.setUint32(offset + 24, p.rawSize, true);
    view.setUint16(offset + 28, p.nameBytes.byteLength, true);
    view.setUint16(offset + 30, 0, true); // extra field length
    view.setUint16(offset + 32, 0, true); // file comment length
    view.setUint16(offset + 34, 0, true); // disk number start
    view.setUint16(offset + 36, 0, true); // internal file attributes
    view.setUint32(offset + 38, 0, true); // external file attributes
    view.setUint32(offset + 42, p.localHeaderOffset, true);
    offset += 46;

    output.set(p.nameBytes, offset);
    offset += p.nameBytes.byteLength;
  }

  // End of central directory record
  view.setUint32(offset, SIG_END_OF_CENTRAL_DIR, true);
  view.setUint16(offset + 4, 0, true); // disk number
  view.setUint16(offset + 6, 0, true); // central dir start disk
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralSectionSize, true);
  view.setUint32(offset + 16, centralDirOffset, true);
  view.setUint16(offset + 20, 0, true); // comment length

  return output;
}
