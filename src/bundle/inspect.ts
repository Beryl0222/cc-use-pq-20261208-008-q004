import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { FrameReader, type Bytes, type RawFrame, WireError } from '../wire/frames.js';
import { parseEvent, demand, integer, type Event, type Sample } from '../protocol/events.js';
import { Ledger } from '../state/ledger.js';
import { crc } from '../wire/checksum.js';
import { fault, type Fault } from '../run/scan.js';
import { BundleFault, type BundleFaultReport } from './errors.js';
import { parseEnvelope, type EnvelopeView } from './envelope.js';
import { ExpansionLimit, inflateRawPartial, inflateRawBounded, inflatePlainBounded, MAX_EXPANDED_PER_PART } from './inflate.js';
import type { BundleManifest, BundlePart } from './manifest.js';
import { summarize, explain } from '../view/coverage.js';

export interface ProvenanceHit {
  part: string;
  index: number;
  /** 压缩载荷在段文件内的 [fileFrom, fileTo)（封装头之后、结尾之前）。 */
  fileFrom: number;
  fileTo: number;
  /** 该压缩段文件在分段文件拼接坐标中的范围。 */
  compressedOffsetFrom: number;
  compressedOffsetTo: number;
  /** 该段展开字节在整段展开流中的区间。 */
  expandedFrom: number;
  expandedTo: number;
  /** 与被查询帧/范围的交集（全局展开坐标）。 */
  rangeFrom: number;
  rangeTo: number;
  /** 交集在该段展开字节内的本地坐标。 */
  localFrom: number;
  localTo: number;
  hash: string;
}

export interface ExpandedSpan {
  index: number;
  part: string;
  hash: string;
  xStart: number;
  xEnd: number;
  payloadFrom: number;
  payloadTo: number;
  compressedBase: number;
  fileBytes: number;
}

export interface BundleRecord {
  raw: RawFrame;
  event: Event;
  provenance: ProvenanceHit[];
}

export interface SegmentStatus {
  index: number;
  part: string;
  bytes: number;
  expectedHash: string;
  actualHash: string;
  hashOk: boolean;
  status: 'confirmed' | 'failed' | 'skipped';
  expandedBytes: number | null;
  expandedRange: Bytes | null;
  payloadRange: Bytes | null;
  container: Record<string, unknown> | null;
  fault: BundleFaultReport | Fault | null;
  frames: number;
}

export interface UnconfirmedFrame {
  frame: Bytes;
  payload: Bytes;
  checksum: string;
  text: string;
  event: Event | null;
  eventError: string | null;
  provenance: ProvenanceHit[];
}

export interface UnconfirmedGroup {
  part: string;
  index: number;
  reason: string;
  decodeError: string | null;
  frames: UnconfirmedFrame[];
}

export interface BundleScan {
  manifest: BundleManifest;
  dir: string;
  ledger: Ledger;
  reader: FrameReader;
  records: BundleRecord[];
  segments: SegmentStatus[];
  spans: ExpandedSpan[];
  cache: Map<number, Buffer>;
  failure: BundleFaultReport | Fault | null;
  unconfirmed: UnconfirmedGroup[];
  /** 停在段级故障时，失败段的下标；否则 -1。 */
  segmentFailureIndex: number;
}

export interface InspectOptions {
  chunk?: number;
  salvage?: boolean;
}

function hitForSpan(span: ExpandedSpan, range: Bytes): ProvenanceHit | null {
  const left = Math.max(range.from, span.xStart);
  const right = Math.min(range.to, span.xEnd);
  if (left >= right) return null;
  return {
    part: span.part, index: span.index,
    fileFrom: span.payloadFrom, fileTo: span.payloadTo,
    compressedOffsetFrom: span.compressedBase + span.payloadFrom,
    compressedOffsetTo: span.compressedBase + span.payloadTo,
    expandedFrom: span.xStart, expandedTo: span.xEnd,
    rangeFrom: left, rangeTo: right,
    localFrom: left - span.xStart, localTo: right - span.xStart,
    hash: span.hash,
  };
}

export function locateExpanded(spans: ExpandedSpan[], from: number, to: number): ProvenanceHit[] {
  return spans
    .map(span => hitForSpan(span, { from, to }))
    .filter((hit): hit is ProvenanceHit => hit !== null);
}

function containerView(env: EnvelopeView): Record<string, unknown> {
  return {
    ok: env.ok,
    codec: env.codec,
    flags: env.flags,
    expandedLength: env.expandedLength,
    compressedLength: env.compressedLength,
    payload: { from: env.payloadFrom, to: env.payloadTo },
    footer: { offset: env.footerOffset, end: env.footerEnd, payloadCrc: env.payloadCrc, tailMarker: env.tailMarker },
    checks: env.checks,
    fault: env.fault ? env.fault.report() : null,
  };
}

async function readSegmentFile(dir: string, part: BundlePart, index: number, chunk: number): Promise<{ bytes: Buffer; hashHex: string }> {
  const path = resolve(dir, part.name);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) {
      throw new BundleFault('manifest', 'not-file', part.name, index, 0, { message: '压缩段不是普通文件' });
    }
    if (stat.size !== part.bytes) {
      throw new BundleFault('manifest', 'length', part.name, index, 0,
        { expected: part.bytes, actual: stat.size, message: '压缩段长度与清单指标不符' });
    }
    const hash = createHash('sha256');
    const pieces: Buffer[] = [];
    const buffer = Buffer.alloc(chunk);
    let delivered = 0;
    while (delivered < part.bytes) {
      const wanted = Math.min(buffer.length, part.bytes - delivered);
      const { bytesRead } = await file.read(buffer, 0, wanted, delivered);
      if (!bytesRead) {
        throw new BundleFault('manifest', 'short-read', part.name, index, delivered, { message: '压缩段中途变短' });
      }
      const piece = Buffer.from(buffer.subarray(0, bytesRead));
      hash.update(piece);
      pieces.push(piece);
      delivered += bytesRead;
    }
    const tail = await file.read(buffer, 0, 1, delivered);
    if (tail.bytesRead > 0) {
      throw new BundleFault('manifest', 'length', part.name, index, delivered, { message: '压缩段实际长度超过清单指标' });
    }
    return { bytes: Buffer.concat(pieces, delivered), hashHex: hash.digest('hex') };
  } finally {
    await file.close();
  }
}

function asBundleFault(error: unknown, part: string, index: number, base: number): BundleFault {
  if (error instanceof BundleFault) {
    error.compressedOffset ??= base;
    return error;
  }
  const code = (error as { code?: string } | null)?.code;
  const issue = code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'symlink' : 'unreadable';
  const fault = new BundleFault('manifest', issue, part, index, 0,
    { code: code ?? null, message: error instanceof Error ? error.message : String(error) });
  fault.compressedOffset = base;
  return fault;
}

function limitFault(error: ExpansionLimit, part: string, index: number, offset: number, base: number): BundleFault {
  const fault = new BundleFault('limit', 'expansion-limit', part, index, offset,
    { expanded: error.expanded, limit: error.limit, message: error.message });
  fault.compressedOffset = base;
  return fault;
}

function decompressFault(error: unknown, part: string, index: number, offset: number, base: number): BundleFault {
  const fault = new BundleFault('compression', 'inflate', part, index, offset,
    { code: (error as { code?: string } | null)?.code ?? null,
      message: error instanceof Error ? error.message : String(error) });
  fault.compressedOffset = base;
  return fault;
}

// 损坏段的尽力推测解码：用独立读取器重放已确认前缀加该段的（可能截断的）展开，
// 把任何依赖失败段的帧单独收集为未确认观测，绝不并入已确认台账。
async function buildUnconfirmed(args: {
  manifest: BundleManifest;
  dir: string;
  failedIndex: number;
  reason: string;
  cache: Map<number, Buffer>;
  spans: ExpandedSpan[];
  confirmedEnd: number;
  chunk: number;
}): Promise<UnconfirmedGroup[]> {
  const { manifest, dir, failedIndex, reason, cache, spans, confirmedEnd, chunk } = args;
  const failedPart = manifest.parts[failedIndex];

  let failedBytes: Buffer = Buffer.alloc(0);
  let payloadFrom = 0;
  let payloadTo = 0;
  try {
    const seg = await readSegmentFile(dir, failedPart, failedIndex, chunk);
    const env = parseEnvelope(seg.bytes, failedPart.name, failedIndex);
    payloadFrom = env.payloadFrom;
    payloadTo = Math.min(env.payloadTo, seg.bytes.length);
    if (payloadTo > payloadFrom) {
      const result = await inflateRawPartial(seg.bytes.subarray(payloadFrom, payloadTo), manifest.maxExpandedBytes);
      failedBytes = result.bytes;
    }
  } catch {
    failedBytes = Buffer.alloc(0);
  }

  const compressedBase = manifest.parts
    .slice(0, failedIndex)
    .reduce((sum, part) => sum + part.bytes, 0);
  const failedSpan: ExpandedSpan = {
    index: failedIndex, part: failedPart.name, hash: failedPart.hash,
    xStart: confirmedEnd, xEnd: confirmedEnd + failedBytes.length,
    payloadFrom, payloadTo, compressedBase, fileBytes: failedPart.bytes,
  };
  const tempSpans = [...spans, failedSpan];
  const feed: Buffer[] = [...spans.map(span => cache.get(span.index) ?? Buffer.alloc(0)), failedBytes];

  const reader = new FrameReader();
  const frames: UnconfirmedFrame[] = [];
  let decodeError: string | null = null;
  try {
    for (const expansion of feed) {
      reader.push(expansion, (raw) => {
        let event: Event | null = null;
        let eventError: string | null = null;
        try {
          event = parseEvent(raw).event;
        } catch (error) {
          eventError = error instanceof Error ? error.message : String(error);
        }
        const provenance = locateExpanded(tempSpans, raw.frame.from, raw.frame.to);
        const touchesFailed = provenance.some(hit => hit.index === failedIndex) ||
          (raw.frame.from < failedSpan.xEnd && raw.frame.to > failedSpan.xStart);
        if (touchesFailed) {
          frames.push({ frame: raw.frame, payload: raw.payload, checksum: raw.checksum,
            text: raw.text, event, eventError, provenance });
        }
      });
    }
    reader.finish();
  } catch (error) {
    decodeError = error instanceof Error ? error.message : String(error);
  }
  return [{ part: failedPart.name, index: failedIndex, reason, decodeError, frames }];
}

export async function inspectBundle(manifestPath: string, manifest: BundleManifest, options: InspectOptions = {}): Promise<BundleScan> {
  const chunk = integer(options.chunk ?? 4096, 'chunk', 0, 1, 1024 * 1024);
  const salvage = options.salvage ?? false;
  const dir = dirname(resolve(manifestPath));
  const reader = new FrameReader();
  const ledger = new Ledger();
  const records: BundleRecord[] = [];
  const segments: SegmentStatus[] = [];
  const spans: ExpandedSpan[] = [];
  const cache = new Map<number, Buffer>();

  let expandedBase = 0;
  let compressedBase = 0;
  let failure: BundleFaultReport | Fault | null = null;
  let segmentFailureIndex = -1;
  let unconfirmed: UnconfirmedGroup[] = [];

  const provenanceFor = (range: Bytes): ProvenanceHit[] => locateExpanded(spans, range.from, range.to);

  const failSegment = async (fault: BundleFault, index: number): Promise<void> => {
    fault.compressedOffset ??= compressedBase;
    const status = segments[index];
    status.fault = fault.report();
    status.status = 'failed';
    failure = fault.report();
    segmentFailureIndex = index;
    if (!salvage) throw fault;
    unconfirmed = await buildUnconfirmed({
      manifest, dir, failedIndex: index, reason: fault.issue, cache, spans,
      confirmedEnd: expandedBase, chunk,
    });
  };

  for (let i = 0; i < manifest.parts.length; i++) {
    const part = manifest.parts[i];
    const status: SegmentStatus = {
      index: i, part: part.name, bytes: part.bytes, expectedHash: part.hash, actualHash: '',
      hashOk: false, status: 'skipped', expandedBytes: null, expandedRange: null,
      payloadRange: null, container: null, fault: null, frames: 0,
    };
    segments.push(status);

    let segmentFile: { bytes: Buffer; hashHex: string };
    try {
      segmentFile = await readSegmentFile(dir, part, i, chunk);
    } catch (error) {
      await failSegment(asBundleFault(error, part.name, i, compressedBase), i);
      break;
    }

    status.actualHash = segmentFile.hashHex;
    status.hashOk = segmentFile.hashHex === part.hash;
    const env = parseEnvelope(segmentFile.bytes, part.name, i);
    const containerFault = env.fault;
    status.container = containerView(env);
    const expansionLimit = Math.min(manifest.maxExpandedBytes, MAX_EXPANDED_PER_PART);

    let expanded: Buffer;
    let payloadFrom: number;
    let payloadTo: number;

    if (env.ok) {
      if (!status.hashOk) {
        await failSegment(new BundleFault('manifest', 'hash', part.name, i, 0,
          { expected: part.hash, actual: segmentFile.hashHex, message: '压缩段内容与清单完整性指标不一致' }), i);
        break;
      }
      if (env.expandedLength > MAX_EXPANDED_PER_PART) {
        await failSegment(new BundleFault('limit', 'expansion-declared', part.name, i, 6,
          { declared: env.expandedLength, limit: MAX_EXPANDED_PER_PART,
            message: '压缩段声明展开量超过每段 8 MiB 上限' }), i);
        break;
      }
      payloadFrom = env.payloadFrom;
      payloadTo = env.payloadTo;
      try {
        expanded = await inflateRawBounded(segmentFile.bytes.subarray(payloadFrom, payloadTo), expansionLimit);
      } catch (error) {
        const fault = error instanceof ExpansionLimit
          ? limitFault(error, part.name, i, payloadTo, compressedBase)
          : decompressFault(error, part.name, i, payloadFrom, compressedBase);
        await failSegment(fault, i);
        break;
      }
      if (expanded.length !== env.expandedLength) {
        await failSegment(new BundleFault('compression', 'expanded-length', part.name, i, payloadFrom,
          { expected: env.expandedLength, actual: expanded.length, message: '展开字节数与封装声明不符' }), i);
        break;
      }
    } else if (env.fault && (env.fault.issue === 'bad-magic' || env.fault.issue === 'short-header')) {
      // 兼容无 ice-segment-v1 封装的纯压缩段：整个段文件就是一条压缩流，
      // 此时清单的 length/hash 是唯一完整性指标，出处范围即整个段文件。
      if (!status.hashOk) {
        await failSegment(new BundleFault('manifest', 'hash', part.name, i, 0,
          { expected: part.hash, actual: segmentFile.hashHex, message: '压缩段内容与清单完整性指标不一致' }), i);
        break;
      }
      payloadFrom = 0;
      payloadTo = segmentFile.bytes.length;
      try {
        const plain = await inflatePlainBounded(segmentFile.bytes, expansionLimit);
        expanded = plain.bytes;
        status.container = {
          ok: true,
          format: plain.mode === 'raw' ? 'plain-deflate-raw' : `plain-${plain.mode}`,
          payload: { from: 0, to: payloadTo },
          note: '段文件不含 ice-segment-v1 封装，按纯压缩流解析',
        };
      } catch (error) {
        if (error instanceof ExpansionLimit) {
          await failSegment(limitFault(error, part.name, i, payloadTo, compressedBase), i);
        } else if (containerFault) {
          await failSegment(containerFault, i);
        }
        break;
      }
    } else if (containerFault) {
      await failSegment(containerFault, i);
      break;
    } else {
      await failSegment(new BundleFault('container', 'invalid-segment', part.name, i, 0,
        { message: '压缩段封装无法识别' }), i);
      break;
    }

    // 该段的完整性、封装结尾与展开上限全部通过后，才允许其展开字节进入已确认流。
    const span: ExpandedSpan = {
      index: i, part: part.name, hash: part.hash,
      xStart: expandedBase, xEnd: expandedBase + expanded.length,
      payloadFrom, payloadTo,
      compressedBase, fileBytes: part.bytes,
    };
    spans.push(span);
    cache.set(i, expanded);
    status.expandedBytes = expanded.length;
    status.expandedRange = { from: span.xStart, to: span.xEnd };
    status.payloadRange = { from: payloadFrom, to: payloadTo };
    status.status = 'confirmed';

    const framesBefore = records.length;
    try {
      reader.push(expanded, (raw) => {
        const located = parseEvent(raw);
        ledger.apply(located);
        records.push({ raw, event: located.event, provenance: provenanceFor(raw.frame) });
      });
    } catch (error) {
      const report = fault(error);
      if (error instanceof WireError) {
        (report as Fault & { provenance?: ProvenanceHit[] }).provenance =
          provenanceFor({ from: error.frameStart, to: error.offset });
      }
      failure = report;
      segmentFailureIndex = i;
      if (!salvage) throw error;
      break;
    }
    status.frames = records.length - framesBefore;
    expandedBase += expanded.length;
    compressedBase += part.bytes;
  }

  if (!failure) {
    try {
      reader.finish();
      ledger.finish(reader.position);
    } catch (error) {
      failure = fault(error);
      if (!salvage) throw error;
    }
  }

  return { manifest, dir, ledger, reader, records, segments, spans, cache, failure, unconfirmed, segmentFailureIndex };
}

// 把一次扫描整理成可输出的 JSON 视图（Buffer 不进入输出）。
export function bundleReport(scan: BundleScan): Record<string, unknown> {
  const recordView = (record: BundleRecord) => ({
    frame: record.raw.frame,
    payload: record.raw.payload,
    checksum: record.raw.checksum,
    event: record.event,
    provenance: record.provenance,
  });
  const unconfirmedView = scan.unconfirmed.map(group => ({
    part: group.part, index: group.index, reason: group.reason, decodeError: group.decodeError,
    frames: group.frames.map(frame => ({
      frame: frame.frame, payload: frame.payload, checksum: frame.checksum, text: frame.text,
      event: frame.event, eventError: frame.eventError, provenance: frame.provenance,
    })),
    observations: group.frames
      .map(frame => frame.event)
      .filter((event): event is Sample => event !== null && event.kind === 'sample')
      .map(event => ({ batch: event.batch, seq: event.seq, strip: event.strip, sector: event.sector,
        from: event.from, to: event.to, state: event.state, note: event.note })),
  }));
  return {
    protocol: 'ice-bundle/1',
    name: scan.manifest.name,
    manifest: {
      version: scan.manifest.version,
      kind: scan.manifest.kind,
      codec: scan.manifest.codec,
      segment: scan.manifest.segment,
      maxExpandedBytes: scan.manifest.maxExpandedBytes,
      partCount: scan.manifest.parts.length,
    },
    limit: MAX_EXPANDED_PER_PART,
    segments: scan.segments,
    totalSegments: scan.manifest.parts.length,
    expandedTotal: scan.reader.position,
    confirmed: {
      offset: scan.ledger.offset,
      readerOffset: scan.reader.position,
      atBoundary: scan.reader.atBoundary(),
      receipts: scan.ledger.receipts,
      receiptCount: scan.ledger.sequence,
      editionCount: scan.ledger.editions.length,
      editions: scan.ledger.current().map(edition => summarize(edition)),
      records: scan.records.map(recordView),
      recordCount: scan.records.length,
    },
    failure: scan.failure,
    unconfirmed: unconfirmedView,
  };
}

// 按批次与条带取回展开后的实际记录字节，并给出压缩分段出处。
export function bundlePayloadEvidence(scan: BundleScan, batch: string, strip: string) {
  const edition = scan.ledger.editions.find(item => item.begin.batch === batch);
  demand(edition, 'batch', 0, '找不到已提交观测批次');
  const sampleEvidence = explain(edition, strip);
  demand(sampleEvidence, 'strip', 0, '找不到已提交条带');
  const target = sampleEvidence;
  const bytes = extractExpandedRange(scan, target.payload.from, target.payload.to);
  const checksum = crc(bytes);
  demand(checksum === target.checksum, 'checksum', target.payload.from, '展开载荷与帧 CRC32C 不符');
  return {
    batch: edition.begin.batch,
    strip: target.sample.strip,
    sample: target.sample,
    frame: target.frame,
    payload: target.payload,
    checksum: target.checksum,
    raw: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    sha: createHash('sha256').update(bytes).digest('hex'),
    provenance: locateExpanded(scan.spans, target.payload.from, target.payload.to),
  };
}

export function extractExpandedRange(scan: BundleScan, from: number, to: number): Buffer {
  const parts: Buffer[] = [];
  for (const span of scan.spans) {
    const left = Math.max(from, span.xStart);
    const right = Math.min(to, span.xEnd);
    if (left >= right) continue;
    const bytes = scan.cache.get(span.index);
    if (!bytes) throw new BundleFault('manifest', 'missing-expansion', span.part, span.index, left,
      { message: '出处对应的展开区间不在已核验缓存中' });
    parts.push(Buffer.from(bytes.subarray(left - span.xStart, right - span.xStart)));
  }
  const result = Buffer.concat(parts, to - from);
  if (result.length !== to - from) {
    throw new BundleFault('wire', 'range', null, null, from, { expected: to - from, actual: result.length });
  }
  return result;
}
