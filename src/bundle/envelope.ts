import { crc } from '../wire/checksum.js';
import { BundleFault } from './errors.js';
import { MAX_EXPANDED_PER_PART } from './inflate.js';

// ice-segment-v1：每个压缩段是一个自描述封装文件。
//
//   偏移  长度  字段
//   0     4    魔数 "ICB1"
//   4     1    压缩编码（1 = RFC1951 raw DEFLATE）
//   5     1    保留标志（0）
//   6     4    展开字节数 u32LE
//   10    4    压缩载荷字节数 C u32LE
//   14    4    头部 CRC32C（覆盖 [0,14)）u32LE
//   18    C    压缩载荷
//   18+C  4    载荷 CRC32C（覆盖压缩载荷）u32LE —— 封装结尾的一部分
//   22+C  4    结尾标记 "END1"
//
// 所有范围均为段文件内的 [起点, 终点)；出错 offset 是段文件内的精确字节位置。

export const BUNDLE_MAGIC = Buffer.from('ICB1', 'ascii');
export const TAIL_MAGIC = Buffer.from('END1', 'ascii');
export const CODEC_RAW_DEFLATE = 1;
export const HEADER_SIZE = 18;
export const FOOTER_SIZE = 8;
export const HEADER_CRC_OFFSET = 14;
export const TAIL_MARKER_OFFSET_SUFFIX = 4;

// 压缩段文件的合理性上界：8 MiB 展开 + deflate 存储块开销 + 封装头尾。
export const MAX_PART_FILE_BYTES = MAX_EXPANDED_PER_PART + 2 * 1024 * 1024;

export function crc32cNumber(bytes: Uint8Array): number {
  return Number.parseInt(crc(bytes), 16) >>> 0;
}

export function assembleEnvelope(expandedLength: number, compressed: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  BUNDLE_MAGIC.copy(header, 0);
  header[4] = CODEC_RAW_DEFLATE;
  header[5] = 0;
  header.writeUInt32LE(expandedLength >>> 0, 6);
  header.writeUInt32LE(compressed.length >>> 0, 10);
  header.writeUInt32LE(crc32cNumber(header.subarray(0, HEADER_CRC_OFFSET)), HEADER_CRC_OFFSET);
  const footer = Buffer.alloc(FOOTER_SIZE);
  footer.writeUInt32LE(crc32cNumber(compressed), 0);
  TAIL_MAGIC.copy(footer, 4);
  return Buffer.concat([header, compressed, footer], HEADER_SIZE + compressed.length + FOOTER_SIZE);
}

export interface EnvelopeChecks {
  magic: boolean;
  codec: boolean;
  headerCrc: boolean;
  bounds: boolean;
  tailMarker: boolean;
  payloadCrc: boolean;
}

export interface EnvelopeView {
  ok: boolean;
  fault: BundleFault | null;
  codec: number;
  flags: number;
  expandedLength: number;
  compressedLength: number;
  payloadFrom: number;
  payloadTo: number;
  footerOffset: number;
  footerEnd: number;
  fileLength: number;
  headerCrc: string;
  payloadCrc: string;
  tailMarker: string;
  checks: EnvelopeChecks;
}

function hex(buffer: Uint8Array): string {
  return Buffer.from(buffer).toString('hex');
}

// 只做结构与封装完整性检查，不抛业务异常；第一个封装错误通过 fault 返回，
// 其 offset 即导致退回的封装出错位置（段文件内坐标）。
export function parseEnvelope(buf: Buffer, part: string, index: number): EnvelopeView {
  const fileLength = buf.length;
  const checks: EnvelopeChecks = {
    magic: false, codec: false, headerCrc: false, bounds: false, tailMarker: false, payloadCrc: false,
  };
  const base = {
    codec: 0, flags: 0, expandedLength: 0, compressedLength: 0,
    payloadFrom: Math.min(HEADER_SIZE, fileLength), payloadTo: Math.min(HEADER_SIZE, fileLength),
    footerOffset: fileLength, footerEnd: fileLength, fileLength,
    headerCrc: '', payloadCrc: '', tailMarker: '', checks,
  };
  if (fileLength < HEADER_SIZE) {
    return { ...base, ok: false, fault: new BundleFault('container', 'short-header', part, index, fileLength,
      { expectedHeader: HEADER_SIZE, actual: fileLength, message: '压缩段封装头部不完整' }) };
  }

  const magicOk = buf.subarray(0, BUNDLE_MAGIC.length).equals(BUNDLE_MAGIC);
  checks.magic = magicOk;
  const codec = buf[4];
  const flags = buf[5];
  checks.codec = codec === CODEC_RAW_DEFLATE;
  const expandedLength = buf.readUInt32LE(6);
  const compressedLength = buf.readUInt32LE(10);
  const storedHeaderCrc = buf.readUInt32LE(HEADER_CRC_OFFSET);
  const headerCrcOk = crc32cNumber(buf.subarray(0, HEADER_CRC_OFFSET)) === storedHeaderCrc;
  checks.headerCrc = headerCrcOk;

  const payloadFrom = HEADER_SIZE;
  const payloadTo = HEADER_SIZE + compressedLength;
  const footerOffset = payloadTo;
  const footerEnd = payloadTo + FOOTER_SIZE;
  const boundsOk = footerEnd === fileLength;
  checks.bounds = boundsOk;

  const view: EnvelopeView = {
    ok: false, fault: null, codec, flags, expandedLength, compressedLength,
    payloadFrom, payloadTo, footerOffset, footerEnd, fileLength,
    headerCrc: (storedHeaderCrc >>> 0).toString(16).padStart(8, '0'),
    payloadCrc: '', tailMarker: '', checks,
  };

  if (!magicOk) {
    view.fault = new BundleFault('container', 'bad-magic', part, index, 0,
      { expectedMagic: BUNDLE_MAGIC.toString('ascii'), actualMagic: hex(buf.subarray(0, 4)),
        message: '压缩段封装魔数不符' });
    return view;
  }
  if (!checks.codec) {
    view.fault = new BundleFault('container', 'bad-codec', part, index, 4,
      { expectedCodec: CODEC_RAW_DEFLATE, actualCodec: codec, message: '不支持的压缩编码' });
    return view;
  }
  if (!headerCrcOk) {
    view.fault = new BundleFault('container', 'header-crc', part, index, HEADER_CRC_OFFSET,
      { expected: (crc32cNumber(buf.subarray(0, HEADER_CRC_OFFSET)) >>> 0).toString(16).padStart(8, '0'),
        actual: view.headerCrc, message: '封装头部 CRC32C 不符' });
    return view;
  }
  if (fileLength < footerEnd) {
    view.fault = new BundleFault('container', 'truncated-footer', part, index, fileLength,
      { footerOffset, footerEnd, expectedFileLength: footerEnd, actualFileLength: fileLength,
        message: '压缩段封装结尾被截断' });
    return view;
  }
  if (fileLength > footerEnd) {
    view.fault = new BundleFault('container', 'trailing-bytes', part, index, footerEnd,
      { footerEnd, actualFileLength: fileLength, extra: fileLength - footerEnd,
        message: '封装结尾之后存在多余字节' });
    return view;
  }

  const storedPayloadCrc = buf.readUInt32LE(footerOffset);
  const tail = buf.subarray(footerOffset + 4, footerEnd);
  const tailMarkerOk = tail.equals(TAIL_MAGIC);
  checks.tailMarker = tailMarkerOk;
  view.payloadCrc = (storedPayloadCrc >>> 0).toString(16).padStart(8, '0');
  view.tailMarker = tail.toString('ascii');

  if (!tailMarkerOk) {
    let badAt = footerOffset + TAIL_MARKER_OFFSET_SUFFIX;
    for (let i = 0; i < TAIL_MAGIC.length; i++) {
      if (tail[i] !== TAIL_MAGIC[i]) { badAt = footerOffset + 4 + i; break; }
    }
    view.fault = new BundleFault('container', 'tail-marker', part, index, badAt,
      { footerOffset, expectedTail: TAIL_MAGIC.toString('ascii'), actualTail: hex(tail),
        message: '压缩段封装结尾标记损坏' });
    return view;
  }

  const payloadCrcOk = crc32cNumber(buf.subarray(payloadFrom, payloadTo)) === storedPayloadCrc;
  checks.payloadCrc = payloadCrcOk;
  if (!payloadCrcOk) {
    view.fault = new BundleFault('container', 'tail-crc', part, index, footerOffset,
      { footerOffset, expected: (crc32cNumber(buf.subarray(payloadFrom, payloadTo)) >>> 0).toString(16).padStart(8, '0'),
        actual: view.payloadCrc, message: '压缩段封装结尾载荷 CRC32C 不符' });
    return view;
  }

  view.ok = true;
  return view;
}
