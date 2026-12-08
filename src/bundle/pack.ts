import { createHash } from 'node:crypto';
import { access, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { demand, integer, key, ProtocolError } from '../protocol/events.js';
import { encodeEvents } from '../run/encode.js';
import { writeExclusive, writeJson } from '../replay/output.js';
import { assembleEnvelope } from './envelope.js';
import { MAX_EXPANDED_PER_PART } from './inflate.js';
import type { BundleManifest, BundlePart } from './manifest.js';

export interface PackSegment {
  index: number;
  name: string;
  bytes: number;
  hash: string;
  expandedBytes: number;
  compressedBytes: number;
  payloadFrom: number;
  payloadTo: number;
}

export interface PackResult {
  manifest: string;
  name: string;
  segmentCount: number;
  expandedBytes: number;
  splitAt: number[];
  segments: PackSegment[];
}

export interface PackOptions {
  output: string;
  name: string;
  prefix: string;
  splitBytes: number;
  splitAt?: number[];
  events?: unknown;
  wireFile?: string;
}

const wireFileLimit = 64 * 1024 * 1024;

export function parseSplitBytes(text: string): number {
  demand(/^\d{1,8}$/.test(text), 'split-bytes', 0, '需要整数分段展开宽度');
  return integer(Number(text), 'split-bytes', 0, 1, MAX_EXPANDED_PER_PART);
}

export function parseSplitAt(text: string): number[] {
  const pieces = text.split(',');
  demand(pieces.length >= 1 && pieces.length <= 256 && pieces.every(item => /^\d{1,10}$/.test(item)),
    'split-at', 0, '分段边界须为逗号分隔的整数偏移');
  const values = pieces.map(item => integer(Number(item), 'split-at', 0, 1, Number.MAX_SAFE_INTEGER));
  return [...new Set(values)].sort((a, b) => a - b);
}

async function readWireFile(path: string): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    demand(stat.isFile(), 'file', 0, '需要普通观测字节文件');
    demand(stat.size <= wireFileLimit, 'file', 0, '待打包文件超过容量限制');
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      demand(bytesRead > 0, 'file', offset, '文件读取中途变短');
      offset += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

function resolveBoundaries(total: number, splitBytes: number, splitAt: number[] | undefined): number[] {
  let cuts: number[];
  if (splitAt !== undefined && splitAt.length > 0) {
    cuts = splitAt;
    for (const boundary of cuts) {
      demand(boundary < total, 'split-at', boundary, '分段边界必须落在展开字节内部');
    }
  } else {
    cuts = [];
    for (let boundary = splitBytes; boundary < total; boundary += splitBytes) cuts.push(boundary);
  }
  const points = [0, ...cuts, total];
  for (let i = 0; i + 1 < points.length; i++) {
    const length = points[i + 1] - points[i];
    demand(length <= MAX_EXPANDED_PER_PART, 'split', points[i],
      '单个压缩段展开超过 8 MiB，请调小分段宽度或增加边界');
  }
  return cuts;
}

function segmentName(prefix: string, index: number): string {
  demand(/^[a-z0-9][a-z0-9_.-]{0,60}$/i.test(prefix) && !prefix.includes('/') && !prefix.includes('\\'),
    'prefix', 0, '压缩段名前缀不合法');
  const name = `${prefix}-${String(index).padStart(4, '0')}.icb`;
  demand(name.length <= 80 && /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(name), 'prefix', index, '压缩段文件名不合法');
  return name;
}

export async function packBundle(options: PackOptions): Promise<PackResult> {
  const { output } = options;
  const name = key(options.name || 'bundle', 'name', 0);
  demand(options.events !== undefined || options.wireFile !== undefined, 'args', 0, '需要事件数组或已编码的 .ice 文件');
  const wire = options.events !== undefined ? encodeEvents(options.events) : await readWireFile(options.wireFile!);
  demand(wire.length > 0, 'events', 0, '没有可打包的观测字节');
  const cuts = resolveBoundaries(wire.length, options.splitBytes, options.splitAt);

  // 清单路径必须是新路径，避免覆盖既有材料。
  try {
    await access(output, constants.F_OK);
    throw new ProtocolError('output', 0, '压缩清单路径已存在');
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
  }

  const directory = dirname(output);
  const segments: PackSegment[] = [];
  const parts: BundlePart[] = [];
  const points = [0, ...cuts, wire.length];
  for (let i = 0; i + 1 < points.length; i++) {
    const start = points[i];
    const end = points[i + 1];
    const expanded = wire.subarray(start, end);
    const compressed = deflateRawSync(expanded, { level: 6 });
    const envelope = assembleEnvelope(expanded.length, compressed);
    const fileName = segmentName(options.prefix || 'seg', i);
    await writeExclusive(join(directory, fileName), envelope);
    const hash = createHash('sha256').update(envelope).digest('hex');
    segments.push({
      index: i, name: fileName, bytes: envelope.length, hash,
      expandedBytes: expanded.length, compressedBytes: compressed.length,
      payloadFrom: 18, payloadTo: 18 + compressed.length,
    });
    parts.push({ name: fileName, bytes: envelope.length, hash });
  }

  const manifest: BundleManifest = {
    version: 2, kind: 'ice-bundle', name, codec: 'deflate-raw', segment: 'ice-segment-v1',
    maxExpandedBytes: MAX_EXPANDED_PER_PART, parts,
  };
  await writeJson(output, manifest);
  return { manifest: output, name, segmentCount: segments.length, expandedBytes: wire.length, splitAt: cuts, segments };
}
