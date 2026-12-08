import { createHash } from 'node:crypto';
import { demand, exact, integer, object } from '../protocol/events.js';
import type { Receipt } from '../state/ledger.js';
import { MAX_EXPANDED_PER_PART } from './inflate.js';
import { canonicalManifestDigest, type BundleManifest, type BundlePart } from './manifest.js';
import type { BundleScan, ExpandedSpan } from './inspect.js';

export interface BundleCursor {
  version: 1;
  kind: 'ice-bundle-cursor';
  name: string;
  manifestDigest: string;
  segments: BundlePart[];
  /** 最后一条收尾收据所在的展开坐标终点（与既有游标语义一致）。 */
  offset: number;
  /** 连续帧读取器已经消费的展开字节数。 */
  readerOffset: number;
  receipts: number;
  chain: string;
  /** 展开流 [0, offset) 的 SHA-256。 */
  prefix: string;
  /** 全部已核验展开字节 [0, readerOffset) 的 SHA-256。 */
  expandedDigest: string;
  receiptsSnapshot: Receipt[];
}

const digestPattern = /^[a-f0-9]{64}$/;
const emptyChain = '0'.repeat(64);

function cursorPart(value: unknown, index: number): BundlePart {
  const row = object(value, index, 'cursor.segment');
  exact(row, ['name', 'bytes', 'hash'], index);
  demand(typeof row.name === 'string' && /^[a-z0-9][a-z0-9_.-]{0,79}$/i.test(row.name) &&
    !row.name.includes('/') && !row.name.includes('\\'), 'segments', index, '游标中的压缩段名不合法');
  demand(typeof row.hash === 'string' && digestPattern.test(row.hash), 'segments.hash', index, '游标中的段摘要不合法');
  return { name: row.name, bytes: integer(row.bytes, 'segments.bytes', index, 0, MAX_EXPANDED_PER_PART + 2 * 1024 * 1024), hash: row.hash };
}

export function parseBundleCursor(value: unknown): BundleCursor {
  const row = object(value, 0, 'bundle-cursor');
  exact(row, ['version', 'kind', 'name', 'manifestDigest', 'segments', 'offset', 'readerOffset',
    'receipts', 'chain', 'prefix', 'expandedDigest', 'receiptsSnapshot'], 0);
  demand(row.version === 1, 'version', 0, '不支持的压缩材料恢复记录');
  demand(row.kind === 'ice-bundle-cursor', 'kind', 0, '不是压缩材料恢复记录');
  demand(typeof row.name === 'string' && /^[a-z][a-z0-9_-]{0,47}$/i.test(row.name), 'name', 0, '游标材料编号不合法');
  demand(typeof row.manifestDigest === 'string' && digestPattern.test(row.manifestDigest), 'manifestDigest', 0, '清单摘要无效');
  demand(Array.isArray(row.segments) && row.segments.length >= 1 && row.segments.length <= 512, 'segments', 0, '游标段清单无效');
  const segments = row.segments.map(cursorPart);
  const offset = integer(row.offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const readerOffset = integer(row.readerOffset, 'readerOffset', 0, offset, Number.MAX_SAFE_INTEGER);
  const receipts = integer(row.receipts, 'receipts', 0, 0, 6000);
  demand(typeof row.chain === 'string' && digestPattern.test(row.chain), 'chain', 0, '收据链摘要无效');
  demand(typeof row.prefix === 'string' && digestPattern.test(row.prefix), 'prefix', 0, '展开前缀摘要无效');
  demand(typeof row.expandedDigest === 'string' && digestPattern.test(row.expandedDigest), 'expandedDigest', 0, '展开全量摘要无效');
  demand(Array.isArray(row.receiptsSnapshot) && row.receiptsSnapshot.length === receipts, 'receiptsSnapshot', 0, '游标收据快照与数量不符');
  if (offset === 0) {
    demand(receipts === 0 && row.chain === emptyChain, 'cursor', 0, '零偏移恢复记录包含额外状态');
  } else {
    demand(receipts > 0, 'cursor', offset, '非零偏移缺少收尾记录');
  }
  return {
    version: 1, kind: 'ice-bundle-cursor', name: row.name, manifestDigest: row.manifestDigest,
    segments, offset, readerOffset, receipts, chain: row.chain, prefix: row.prefix,
    expandedDigest: row.expandedDigest, receiptsSnapshot: row.receiptsSnapshot as Receipt[],
  };
}

export function hashExpandedRange(spans: ExpandedSpan[], cache: Map<number, Buffer>, from: number, to: number): string {
  const hash = createHash('sha256');
  for (const span of spans) {
    const left = Math.max(from, span.xStart);
    const right = Math.min(to, span.xEnd);
    if (left >= right) continue;
    const bytes = cache.get(span.index);
    if (!bytes) continue;
    hash.update(bytes.subarray(left - span.xStart, right - span.xStart));
  }
  return hash.digest('hex');
}

export function buildBundleCursor(scan: BundleScan, manifest: BundleManifest): BundleCursor {
  const offset = scan.ledger.offset;
  const readerOffset = scan.reader.position;
  return {
    version: 1,
    kind: 'ice-bundle-cursor',
    name: manifest.name,
    manifestDigest: canonicalManifestDigest(manifest),
    segments: manifest.parts.map(part => ({ ...part })),
    offset,
    readerOffset,
    receipts: scan.ledger.sequence,
    chain: scan.ledger.fingerprint,
    prefix: hashExpandedRange(scan.spans, scan.cache, 0, offset),
    expandedDigest: hashExpandedRange(scan.spans, scan.cache, 0, readerOffset),
    receiptsSnapshot: scan.ledger.receipts.map(receipt => ({ ...receipt })),
  };
}

export interface CursorCheck {
  matched: boolean;
  differences: string[];
  revokedReceipts: Receipt[];
}

function receiptKey(receipt: Receipt): string {
  return [receipt.batch, receipt.outcome, receipt.digest ?? '-', receipt.byteRange.from, receipt.byteRange.to].join('|');
}

// 用恢复记录核对当前材料：段指标、段核验状态、收据链与展开摘要。
// 末段被篡改时，依赖该段的收据会出现在 revokedReceipts 中，不得保留为已确认。
export function checkBundleCursor(cursor: BundleCursor, scan: BundleScan, manifest: BundleManifest): CursorCheck {
  const differences: string[] = [];
  if (cursor.name !== manifest.name) differences.push('name');
  if (cursor.manifestDigest !== canonicalManifestDigest(manifest)) differences.push('manifest');
  const bound = cursor.segments;
  const current = manifest.parts;
  if (bound.length !== current.length || bound.some((part, i) =>
    part.name !== current[i]?.name || part.bytes !== current[i]?.bytes || part.hash !== current[i]?.hash)) {
    differences.push('segments-metrics');
  }
  for (const status of scan.segments) {
    const boundPart = bound.find(part => part.name === status.part);
    if (boundPart && status.status !== 'confirmed') {
      differences.push(`segment-${status.part}:${status.fault?.issue ?? status.status}`);
    }
  }
  if (scan.failure) differences.push(`scan-failure:${'issue' in scan.failure ? scan.failure.issue : 'fault'}`);
  if (cursor.receipts !== scan.ledger.sequence) {
    differences.push(`receipts:${cursor.receipts}->${scan.ledger.sequence}`);
  }
  if (cursor.chain !== scan.ledger.fingerprint) differences.push('chain');
  if (cursor.offset !== scan.ledger.offset) differences.push(`offset:${cursor.offset}->${scan.ledger.offset}`);
  if (hashExpandedRange(scan.spans, scan.cache, 0, scan.ledger.offset) !== cursor.prefix) differences.push('prefix');
  if (hashExpandedRange(scan.spans, scan.cache, 0, scan.reader.position) !== cursor.expandedDigest) {
    differences.push('expanded');
  }
  const currentKeys = new Set(scan.ledger.receipts.map(receiptKey));
  const revokedReceipts = cursor.receiptsSnapshot.filter(receipt => !currentKeys.has(receiptKey(receipt)));
  return { matched: differences.length === 0, differences, revokedReceipts };
}
