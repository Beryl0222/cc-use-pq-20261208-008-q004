import { createHash } from 'node:crypto';
import { demand, exact, integer, key, object } from '../protocol/events.js';
import { MAX_PART_FILE_BYTES } from './envelope.js';
import { MAX_EXPANDED_PER_PART } from './inflate.js';

export interface BundlePart {
  name: string;
  bytes: number;
  hash: string;
}

export interface BundleManifest {
  version: 1 | 2;
  kind: 'ice-bundle';
  name: string;
  codec: 'deflate-raw';
  segment: 'ice-segment-v1';
  maxExpandedBytes: number;
  parts: BundlePart[];
}

const hashPattern = /^[a-f0-9]{64}$/;
const namePattern = /^[a-z0-9][a-z0-9_.-]{0,79}$/i;
const totalBytesLimit = 1024 * 1024 * 1024;

function part(value: unknown, index: number): BundlePart {
  const row = object(value, index, 'part');
  exact(row, ['name', 'bytes', 'hash'], index);
  const name = row.name;
  const hash = row.hash;
  demand(typeof name === 'string' && namePattern.test(name) && basenameIsItself(name),
    'part.name', index, '压缩段必须是清单同目录下的普通文件名');
  demand(typeof hash === 'string' && hashPattern.test(hash), 'part.hash', index, '压缩段完整性指标须为小写 SHA-256');
  return { name, bytes: integer(row.bytes, 'part.bytes', index, 0, MAX_PART_FILE_BYTES), hash };
}

function basenameIsItself(name: string): boolean {
  // 与 path.basename 对常见分隔符的判定保持一致，但不引入平台差异。
  return !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..';
}

export function readBundleManifest(value: unknown): BundleManifest {
  const row = object(value, 0, 'bundle-manifest');
  const version = row.version;
  demand(version === 1 || version === 2, 'version', 0, '不支持的压缩分段清单版本');
  let name: string;
  let maxExpandedBytes = MAX_EXPANDED_PER_PART;
  if (version === 1) {
    // 兼容既有分片清单形状：version:1 + name + parts[{name,bytes,hash}]，
    // 其中每个分片按 ice-segment-v1 压缩封装解释。
    exact(row, ['version', 'name', 'parts'], 0);
    name = key(row.name, 'manifest.name', 0);
  } else {
    exact(row, ['version', 'kind', 'name', 'codec', 'segment', 'maxExpandedBytes', 'parts'], 0);
    demand(row.kind === 'ice-bundle', 'kind', 0, '不是压缩分段材料清单');
    demand(row.codec === 'deflate-raw', 'codec', 0, '只支持 raw DEFLATE 压缩段');
    demand(row.segment === 'ice-segment-v1', 'segment', 0, '不支持的压缩段封装格式');
    maxExpandedBytes = integer(row.maxExpandedBytes, 'maxExpandedBytes', 0, 1, MAX_EXPANDED_PER_PART);
    name = key(row.name, 'manifest.name', 0);
  }
  demand(Array.isArray(row.parts) && row.parts.length >= 1 && row.parts.length <= 512,
    'parts', 0, '压缩段数量须在 1 到 512 之间');
  const parts = row.parts.map((entry, index) => part(entry, index));
  demand(new Set(parts.map(item => item.name)).size === parts.length, 'parts', 0, '同一压缩段不能重复入流');
  const total = parts.reduce((sum, item) => sum + item.bytes, 0);
  demand(total <= totalBytesLimit, 'parts', 0, '压缩段总字节超限');
  return { version, kind: 'ice-bundle', name, codec: 'deflate-raw', segment: 'ice-segment-v1',
    maxExpandedBytes, parts };
}

// 清单的规范化摘要：与键顺序、空白无关，用于恢复记录绑定。
export function canonicalManifestDigest(manifest: BundleManifest): string {
  return createHash('sha256').update(stableJson(manifest), 'utf8').digest('hex');
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return '{' + Object.keys(row).sort().map(k => JSON.stringify(k) + ':' + stableJson(row[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
