import { deflateRawSync, inflateRawSync } from "node:zlib";

/**
 * xlsx 公式缓存的 ZIP 预检与重打包（只在 formula-cache worker 里跑）。
 *
 * 两条硬规矩：
 *
 *   1. **预检必须在解压之前**（P0-3）。公式缓存要解 xlsx 里的工作表 XML，而一个几十 KB
 *      的构造包可以解出几个 GB——所以在 `JSZip` / zlib 碰任何一个条目之前，先自己读
 *      End of Central Directory + Central Directory，按「条目数 / 总解压字节 / 单个 XML /
 *      压缩比」拒绝。目录里的尺寸是**自述**的（构造包可以撒谎），所以真正解压时仍按
 *      每次读取的上限硬截断（`maxOutputLength`），超了立刻抛，不先解完再检查。
 *   2. **只重写被改过的工作表**（P0-6）。其它条目的压缩字节原样拷进新 zip，不经过
 *      解压 / 重压缩——图片、样式、数据透视这些部件连一个字节都不动，也省掉整包重压缩。
 *
 * 这里刻意不依赖 JSZip：zip 结构只有「目录 + 本地头 + 数据」三段，自己写能同时拿到
 * 原始压缩数据与精确的预算控制；JSZip 的 `generateAsync` 会把所有条目重新压缩一遍，
 * 正好违反第 2 条。
 */

/** 一个工作簿最多多少个 zip 条目（正常 xlsx 几十到几百） */
export const ZIP_MAX_ENTRIES = 4096;
/** 整包最多解压出多少字节（含图片等非 XML 部件） */
export const ZIP_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
/** 单个 XML 部件最多解压多少字节（32 MB 的工作表 XML 已经远超正常 2000×50 的可视窗口） */
export const ZIP_MAX_XML_BYTES = 32 * 1024 * 1024;
/** 压缩比上限：解压字节 / 压缩字节（小于 1 MB 的条目不做单条判定，避免误伤小文件） */
export const ZIP_MAX_COMPRESSION_RATIO = 200;
/** 单条压缩比判定从多少字节起算 */
export const ZIP_RATIO_MIN_BYTES = 1024 * 1024;
/** 生成的新 zip 最多多少字节（正常只差几张工作表，留足余量） */
export const ZIP_MAX_OUTPUT_BYTES = 80 * 1024 * 1024;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_BYTES = 22;
const MAX_COMMENT_BYTES = 0xffff;
const ZIP64_MARKER_16 = 0xffff;
const ZIP64_MARKER_32 = 0xffffffff;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

/** central directory 里一条记录（字段含义见 PKWARE APPNOTE） */
export interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  modTime: number;
  modDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttributes: number;
  /** 本地文件头在整份 zip 里的偏移 */
  localHeaderOffset: number;
  /** 压缩数据在整份 zip 里的偏移（已跨过本地头 + 文件名 + extra） */
  dataOffset: number;
}

export type ZipParseResult =
  | { ok: true; entries: ZipEntry[] }
  | { ok: false; reason: string };

export interface ZipBudgetLimits {
  maxEntries: number;
  maxTotalUncompressedBytes: number;
  maxXmlBytes: number;
  maxCompressionRatio: number;
  ratioMinBytes: number;
}

export const DEFAULT_ZIP_BUDGET: ZipBudgetLimits = {
  maxEntries: ZIP_MAX_ENTRIES,
  maxTotalUncompressedBytes: ZIP_MAX_UNCOMPRESSED_BYTES,
  maxXmlBytes: ZIP_MAX_XML_BYTES,
  maxCompressionRatio: ZIP_MAX_COMPRESSION_RATIO,
  ratioMinBytes: ZIP_RATIO_MIN_BYTES,
};

export type ZipBudgetResult = { ok: true } | { ok: false; reason: string };

/** 文件尾找 EOCD：注释最长 65535 字节，所以只扫最后 22 + 65535 字节 */
function findEndOfCentralDirectory(bytes: Buffer): number | null {
  const earliest = Math.max(0, bytes.length - EOCD_MIN_BYTES - MAX_COMMENT_BYTES);
  for (let offset = bytes.length - EOCD_MIN_BYTES; offset >= earliest; offset -= 1) {
    if (bytes.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    const commentLength = bytes.readUInt16LE(offset + 20);
    if (offset + EOCD_MIN_BYTES + commentLength <= bytes.length) return offset;
  }
  return null;
}

const fail = (reason: string): ZipParseResult => ({ ok: false, reason });

/**
 * 读中央目录。**只读结构，不解压任何内容**；尺寸 / 偏移都对着真实字节做边界校验。
 * ZIP64、加密、多卷、非 STORE/DEFLATE 都在这里或预算检查里结构化拒绝。
 */
export function parseZipDirectory(input: Uint8Array): ZipParseResult {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < EOCD_MIN_BYTES) return fail("not-a-zip");

  const eocdOffset = findEndOfCentralDirectory(bytes);
  if (eocdOffset === null) return fail("not-a-zip");

  const diskNumber = bytes.readUInt16LE(eocdOffset + 4);
  const centralDisk = bytes.readUInt16LE(eocdOffset + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocdOffset + 8);
  const totalEntries = bytes.readUInt16LE(eocdOffset + 10);
  const centralSize = bytes.readUInt32LE(eocdOffset + 12);
  const centralOffset = bytes.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    return fail("zip-multi-disk");
  }
  if (totalEntries === ZIP64_MARKER_16 || centralSize === ZIP64_MARKER_32 || centralOffset === ZIP64_MARKER_32) {
    return fail("zip64-unsupported");
  }
  if (centralOffset + centralSize > bytes.length || centralOffset < 0) return fail("zip-truncated");

  const entries: ZipEntry[] = [];
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > centralOffset + centralSize) return fail("zip-truncated");
    if (bytes.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) return fail("zip-central-corrupt");

    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const modTime = bytes.readUInt16LE(cursor + 12);
    const modDate = bytes.readUInt16LE(cursor + 14);
    const crc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const externalAttributes = bytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = bytes.readUInt32LE(cursor + 42);

    const next = cursor + 46 + nameLength + extraLength + commentLength;
    if (next > centralOffset + centralSize) return fail("zip-truncated");
    if (compressedSize === ZIP64_MARKER_32 || uncompressedSize === ZIP64_MARKER_32) {
      return fail("zip64-unsupported");
    }

    const nameStart = cursor + 46;
    const name = bytes.toString(flags & 0x0800 ? "utf8" : "latin1", nameStart, nameStart + nameLength);

    // 本地头：拿数据偏移，并核对名字（两处不一致就是构造包 / 目录损坏）
    if (localHeaderOffset + 30 > bytes.length) return fail("zip-truncated");
    if (bytes.readUInt32LE(localHeaderOffset) !== LOCAL_SIGNATURE) return fail("zip-local-corrupt");
    const localNameLength = bytes.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localHeaderOffset + 28);
    const localNameStart = localHeaderOffset + 30;
    if (localNameStart + localNameLength + localExtraLength > bytes.length) return fail("zip-truncated");
    const localName = bytes.toString(
      (bytes.readUInt16LE(localHeaderOffset + 6) & 0x0800) !== 0 ? "utf8" : "latin1",
      localNameStart,
      localNameStart + localNameLength,
    );
    if (localName !== name) return fail("zip-local-name-mismatch");

    const dataOffset = localNameStart + localNameLength + localExtraLength;
    if (dataOffset + compressedSize > bytes.length) return fail("zip-truncated");

    entries.push({
      name,
      flags,
      method,
      modTime,
      modDate,
      crc,
      compressedSize,
      uncompressedSize,
      externalAttributes,
      localHeaderOffset,
      dataOffset,
    });
    cursor = next;
  }
  if (cursor !== centralOffset + centralSize) return fail("zip-central-size-mismatch");
  return { ok: true, entries };
}

const isXmlPart = (name: string): boolean => /\.(?:xml|rels)$/i.test(name);

/**
 * 解压前的预算闸。所有数字都来自中央目录（自述），所以这里只负责「明显不可能」的包；
 * 真正的防 OOM 在每次 `readZipEntry` 的硬上限。
 */
export function checkZipBudget(
  input: Uint8Array,
  entries: readonly ZipEntry[],
  limits: ZipBudgetLimits = DEFAULT_ZIP_BUDGET,
): ZipBudgetResult {
  if (entries.length > limits.maxEntries) {
    return { ok: false, reason: `zip-entry-budget:${entries.length}` };
  }
  let totalUncompressed = 0;
  for (const entry of entries) {
    if ((entry.flags & FLAG_ENCRYPTED) !== 0) return { ok: false, reason: "zip-encrypted" };
    if (entry.method !== METHOD_STORE && entry.method !== METHOD_DEFLATE) {
      return { ok: false, reason: `zip-compression-unsupported:${entry.method}` };
    }
    totalUncompressed += entry.uncompressedSize;
    if (totalUncompressed > limits.maxTotalUncompressedBytes) {
      return { ok: false, reason: `zip-uncompressed-budget:${totalUncompressed}` };
    }
    if (isXmlPart(entry.name) && entry.uncompressedSize > limits.maxXmlBytes) {
      return { ok: false, reason: `zip-xml-budget:${entry.name}` };
    }
    if (entry.method === METHOD_STORE && entry.compressedSize !== entry.uncompressedSize) {
      return { ok: false, reason: `zip-entry-corrupt:${entry.name}` };
    }
    if (
      entry.uncompressedSize >= limits.ratioMinBytes &&
      entry.compressedSize > 0 &&
      entry.uncompressedSize / entry.compressedSize > limits.maxCompressionRatio
    ) {
      return { ok: false, reason: `zip-ratio-budget:${entry.name}` };
    }
  }
  if (input.length > 0 && totalUncompressed / input.length > limits.maxCompressionRatio) {
    return { ok: false, reason: `zip-ratio-budget-total:${totalUncompressed}` };
  }
  return { ok: true };
}

export type ZipEntryRead = { ok: true; data: Buffer } | { ok: false; reason: string };

/**
 * 解压一个条目，输出硬上限 `maxBytes`（`maxOutputLength` 由 zlib 在解压过程中截断）。
 * 不信任目录里的 uncompressedSize：构造包把它写小也没用。
 */
export function readZipEntry(input: Uint8Array, entry: ZipEntry, maxBytes: number): ZipEntryRead {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const payload = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  if (entry.method === METHOD_STORE) {
    if (payload.length > maxBytes) return { ok: false, reason: `zip-entry-too-large:${entry.name}` };
    return { ok: true, data: Buffer.from(payload) };
  }
  if (payload.length === 0) {
    return entry.uncompressedSize === 0
      ? { ok: true, data: Buffer.alloc(0) }
      : { ok: false, reason: `zip-entry-corrupt:${entry.name}` };
  }
  try {
    // `maxOutputLength` 由 zlib 在解压过程中截断：超限直接抛，不会先解完再检查
    return { ok: true, data: inflateRawSync(payload, { maxOutputLength: maxBytes }) };
  } catch (cause) {
    const code = cause instanceof Error && "code" in cause ? String(cause.code) : "";
    if (code === "ERR_BUFFER_TOO_LARGE") return { ok: false, reason: `zip-entry-too-large:${entry.name}` };
    return { ok: false, reason: `zip-entry-corrupt:${entry.name}` };
  }
}

/* ------------------------------------------------------------------ */
/* 重打包：未改动的条目原样拷贝压缩字节，改动过的重新压缩             */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** CRC-32（zip 目录里那个字段）。自己实现避免依赖较新的 `zlib.crc32` */
export function crc32(data: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of data) {
    value = (CRC_TABLE[(value ^ byte) & 0xff] as number) ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

export type ZipRewriteResult = { ok: true; bytes: Buffer } | { ok: false; reason: string };

/**
 * 用替换表重打包：`replacements` 里的条目用新内容重新压缩，其它条目直接拷贝原始
 * 压缩数据（连解压都不做）。这是 P0-6「其它部件字节不变」的执行点。
 *
 * 本地头一律重写（尺寸 / CRC 写实、清掉 data descriptor 标志），不复制原来的 extra
 * 字段：OOXML 不依赖 zip extra，构造包里的 extra 反而可能是攻击面。
 */
export function rewriteZip(
  input: Uint8Array,
  entries: readonly ZipEntry[],
  replacements: ReadonlyMap<string, Uint8Array>,
): ZipRewriteResult {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    if (offset > ZIP64_MARKER_32) return { ok: false, reason: "zip-output-too-large" };
    const name = Buffer.from(entry.name, "utf8");
    if (name.length > ZIP64_MARKER_16) return { ok: false, reason: "zip-name-too-long" };

    const replacement = replacements.get(entry.name);
    let method = entry.method;
    let crc = entry.crc;
    let compressedSize = entry.compressedSize;
    let uncompressedSize = entry.uncompressedSize;
    let payload: Buffer;

    if (replacement !== undefined) {
      payload = deflateRawSync(replacement);
      method = METHOD_DEFLATE;
      crc = crc32(replacement);
      compressedSize = payload.length;
      uncompressedSize = replacement.length;
    } else {
      payload = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
    }

    const flags = entry.flags & ~FLAG_DATA_DESCRIPTOR;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(entry.modTime, 10);
    local.writeUInt16LE(entry.modDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressedSize, 18);
    local.writeUInt32LE(uncompressedSize, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // extra length
    name.copy(local, 30);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(entry.modTime, 12);
    central.writeUInt16LE(entry.modDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressedSize, 20);
    central.writeUInt32LE(uncompressedSize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE(entry.externalAttributes, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);

    localChunks.push(local, payload);
    centralChunks.push(central);
    offset += local.length + payload.length;
    if (offset > ZIP64_MARKER_32) return { ok: false, reason: "zip-output-too-large" };
  }

  const centralOffset = offset;
  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  if (centralSize > ZIP64_MARKER_32 || entries.length > ZIP64_MARKER_16) {
    return { ok: false, reason: "zip-output-too-large" };
  }
  const eocd = Buffer.alloc(EOCD_MIN_BYTES);
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return { ok: true, bytes: Buffer.concat([...localChunks, ...centralChunks, eocd]) };
}
