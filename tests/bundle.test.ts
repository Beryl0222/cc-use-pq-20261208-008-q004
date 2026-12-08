import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { batch, material, sample, scratch, sha, wire } from './fixtures.js';
import { encodeEvents } from '../src/run/encode.js';
import { packBundle, parseSplitAt, parseSplitBytes } from '../src/bundle/pack.js';
import { readBundleManifest, canonicalManifestDigest } from '../src/bundle/manifest.js';
import { bundlePayloadEvidence, bundleReport, inspectBundle, locateExpanded } from '../src/bundle/inspect.js';
import { buildBundleCursor, checkBundleCursor, parseBundleCursor } from '../src/bundle/cursor.js';
import { assembleEnvelope } from '../src/bundle/envelope.js';
import { MAX_EXPANDED_PER_PART } from '../src/bundle/inflate.js';
import type { Event } from '../src/protocol/events.js';

const program = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function cli(...args: string[]): any {
  return JSON.parse(execFileSync(process.execPath, [program, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
}

function cliFailure(...args: string[]): any {
  const result = spawnSync(process.execPath, [program, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  assert.equal(result.status, 2, result.stdout);
  return JSON.parse(result.stderr);
}

function crossEvents(): Event[] {
  return [
    { kind: 'begin', batch: 'cross', district: 'north', observed: '2026-12-08T02:30:00Z', count: 2 },
    sample('cross', 1, { strip: 'alpha', note: '早班岸站' }),
    sample('cross', 2, { strip: 'beta', state: 'drift', note: '跨段观测：浮冰 🧊 与非 ASCII 字符' }),
    { kind: 'commit', batch: 'cross', count: 2 },
  ];
}

async function buildCrossBundle(directory: string, boundaryOffset?: number) {
  const events = crossEvents();
  const ice = join(directory, 'cross.ice');
  const wb = encodeEvents(events);
  await writeFile(ice, wb);
  let boundary = boundaryOffset;
  if (boundary === undefined) {
    const marker = Buffer.from('跨段观测', 'utf8');
    const at = wb.indexOf(marker);
    assert.ok(at > 0, '测试标记必须出现在展开流中');
    boundary = at + 1; // 切在“跨”字的 UTF-8 字节序列内部
  }
  const manifestPath = join(directory, 'bundle.json');
  const packed = await packBundle({
    output: manifestPath, name: 'daily', prefix: 'seg',
    splitBytes: 65_536, splitAt: [boundary], wireFile: ice,
  });
  const manifest = readBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
  return { wb, boundary, manifestPath, manifest, packed };
}

test('CLI 帮助列出压缩分段命令与别名', () => {
  const help = cli('--help');
  for (const name of ['pack', 'bundle', 'bundle-locate', 'bundle-evidence', 'unpack', 'compress']) {
    assert.ok(help.commands.includes(name), name);
  }
});

test('有效材料：含非 ASCII 的同一条观测跨压缩段，可核回展开字节与压缩范围', async () => {
  await scratch(async directory => {
    const { wb, boundary, manifestPath, manifest, packed } = await buildCrossBundle(directory);
    assert.ok(boundary > 0 && boundary < wb.length);
    assert.equal(packed.segmentCount, 2);
    assert.deepEqual(packed.segments.map(s => s.name), ['seg-0000.icb', 'seg-0001.icb']);

    const scan = await inspectBundle(manifestPath, manifest, { chunk: 3 });
    assert.equal(scan.failure, null);
    assert.equal(scan.reader.position, wb.length);
    assert.equal(scan.ledger.receipts.length, 1);
    assert.equal(scan.ledger.receipts[0].batch, 'cross');

    const beta = scan.records.find(record => record.event.kind === 'sample' && record.event.strip === 'beta')!;
    assert.ok(beta, 'beta 观测必须被解析');
    assert.equal(beta.provenance.length, 2, 'beta 帧横跨两个压缩段');
    assert.deepEqual(beta.provenance.map(hit => hit.part), ['seg-0000.icb', 'seg-0001.icb']);
    // 帧本身的展开范围跨边界
    assert.ok(beta.raw.frame.from < boundary && beta.raw.frame.to > boundary);

    const evidence = bundlePayloadEvidence(scan, 'cross', 'beta');
    assert.match(evidence.raw, /跨段观测：浮冰 🧊 与非 ASCII 字符/);
    assert.equal(evidence.provenance.length, 2);
    // 用出处给出的段内压缩范围解压并按本地展开坐标拼接，必须逐字节还原载荷
    const rebuilt = Buffer.concat(await Promise.all(evidence.provenance.map(async hit => {
      const segment = await readFile(join(directory, hit.part));
      const expanded = inflateRawSync(segment.subarray(hit.fileFrom, hit.fileTo));
      return expanded.subarray(hit.localFrom, hit.localTo);
    })));
    assert.deepEqual(rebuilt, Buffer.from(evidence.raw, 'utf8'));
    for (const hit of evidence.provenance) {
      const segment = await readFile(join(directory, hit.part));
      assert.equal(hit.hash, sha(segment));
      assert.equal(hit.fileFrom, 18);
      assert.equal(hit.fileTo, hit.fileFrom + packed.segments[hit.index].compressedBytes);
    }

    // CLI 视图与 bundle-locate 给出同样的归属和坐标
    const report = cli('bundle', '--file', manifestPath, '--chunk', '1');
    assert.equal(report.failure, null);
    assert.equal(report.expandedTotal, wb.length);
    assert.equal(report.confirmed.receiptCount, 1);
    const cliBeta = report.confirmed.records.find((r: any) => r.event?.strip === 'beta');
    assert.equal(cliBeta.provenance.length, 2);

    const located = cli('bundle-locate', '--file', manifestPath,
      '--from', String(evidence.payload.from), '--to', String(evidence.payload.to));
    assert.equal(located.hits.length, 2);
    const locatedPieces = await Promise.all(located.hits.map(async (hit: any) => {
      const segment = await readFile(join(directory, hit.part));
      return inflateRawSync(segment.subarray(hit.fileFrom, hit.fileTo)).subarray(hit.localFrom, hit.localTo);
    }));
    const locatedRebuilt = Buffer.concat(locatedPieces);
    assert.deepEqual(locatedRebuilt, wb.subarray(evidence.payload.from, evidence.payload.to));

    const cliEvidence = cli('bundle-evidence', '--file', manifestPath, '--batch', 'cross', '--strip', 'beta');
    assert.match(cliEvidence.raw, /跨段观测：浮冰 🧊 与非 ASCII 字符/);

    // 别名 unpack 等价于 bundle
    const alias = cli('unpack', '--file', manifestPath);
    assert.equal(alias.confirmed.receiptCount, 1);
  });
});

test('末段封装结尾损坏：严格命令报出封装出错位置， salvage 分离已确认与未确认，游标触发撤销', async () => {
  await scratch(async directory => {
    const { manifestPath, packed } = await buildCrossBundle(directory);
    const cursorPath = join(directory, 'cursor.json');
    const saved = cli('bundle', '--file', manifestPath, '--save', cursorPath);
    assert.equal(saved.cursor.receipts, 1);
    const cursorOnDisk = parseBundleCursor(JSON.parse(await readFile(cursorPath, 'utf8')));
    assert.equal(cursorOnDisk.segments.length, 2);
    const goodCheck = checkBundleCursor(cursorOnDisk, await inspectBundle(manifestPath,
      readBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8'))), { chunk: 4 }),
      readBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8'))));
    assert.equal(goodCheck.matched, true);

    const last = packed.segments[1];
    const lastPath = join(directory, last.name);
    const tampered = await readFile(lastPath);
    tampered[tampered.length - 1] ^= 0xff; // 破坏结尾标记 END1 的最后一个字节
    await writeFile(lastPath, tampered);

    const fault = cliFailure('bundle', '--file', manifestPath);
    assert.equal(fault.layer, 'container');
    assert.equal(fault.issue, 'tail-marker');
    assert.equal(fault.part, last.name);
    assert.equal(fault.index, 1);
    assert.equal(fault.offset, tampered.length - 1);
    assert.equal(fault.footerOffset, tampered.length - 8);
    assert.equal(fault.compressedOffset, packed.segments[0].bytes);

    const salvaged = cli('bundle', '--file', manifestPath, '--salvage', 'yes', '--cursor', cursorPath);
    assert.equal(salvaged.failure.issue, 'tail-marker');
    assert.equal(salvaged.failure.offset, tampered.length - 1);
    // 依赖末段的 cross 批次收尾帧无法完成，已确认台账不得保留该收据或 beta 观测
    assert.equal(salvaged.confirmed.receiptCount, 0);
    assert.equal(salvaged.confirmed.editions.length, 0);
    assert.ok(!salvaged.confirmed.records.some((r: any) => r.event?.strip === 'beta'));
    assert.ok(salvaged.confirmed.records.some((r: any) => r.event?.strip === 'alpha'));

    const group = salvaged.unconfirmed[0];
    assert.equal(group.part, last.name);
    assert.equal(group.reason, 'tail-marker');
    const beta = group.frames.find((frame: any) => frame.event?.strip === 'beta');
    assert.ok(beta, '跨段 beta 观测必须出现在未确认列表');
    assert.deepEqual(beta.provenance.map((h: any) => h.part), ['seg-0000.icb', 'seg-0001.icb']);
    assert.match(beta.text, /跨段观测/);
    assert.ok(group.observations.some((o: any) => o.strip === 'beta'));

    assert.equal(salvaged.cursorCheck.matched, false);
    assert.ok(salvaged.cursorCheck.revokedReceipts.some((r: any) => r.batch === 'cross'));

    // bundle-locate 在 salvage 下仍可复核此前已核验区间
    const located = cli('bundle-locate', '--file', manifestPath, '--salvage', 'yes', '--from', '0', '--to', '40');
    assert.ok(located.hits.length >= 1);
  });
});

test('末段结尾 CRC 字段损坏定位到封装尾部 CRC 偏移', async () => {
  await scratch(async directory => {
    const { manifestPath, packed } = await buildCrossBundle(directory);
    const last = packed.segments[1];
    const path = join(directory, last.name);
    const bytes = await readFile(path);
    const footerOffset = bytes.length - 8;
    bytes[footerOffset] ^= 0x01; // 翻转载荷 CRC32C 的首字节
    await writeFile(path, bytes);
    const fault = cliFailure('bundle', '--file', manifestPath);
    assert.equal(fault.issue, 'tail-crc');
    assert.equal(fault.part, last.name);
    assert.equal(fault.offset, footerOffset);
    assert.equal(fault.footerOffset, footerOffset);
  });
});

test('清单完整性指标与文件不符时按 manifest/hash 退回且不影响此前段', async () => {
  await scratch(async directory => {
    const { manifestPath } = await buildCrossBundle(directory);
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.parts[1].hash = '0'.repeat(64);
    await writeFile(manifestPath, JSON.stringify(manifest));
    const salvaged = cli('bundle', '--file', manifestPath, '--salvage', 'yes');
    assert.equal(salvaged.failure.layer, 'manifest');
    assert.equal(salvaged.failure.issue, 'hash');
    assert.equal(salvaged.failure.part, 'seg-0001.icb');
    assert.equal(salvaged.confirmed.recordCount, 2); // begin + alpha 完全位于首段
  });
});

test('每个压缩段展开超过 8 MiB 时交代对应段并保留此前已核验区间', async () => {
  await scratch(async directory => {
    const good = wire(batch('capok'));
    const goodEnv = assembleEnvelope(good.length, deflateRawSync(good));
    const bombExpanded = Buffer.alloc(MAX_EXPANDED_PER_PART + 1024, 0);
    const bombCompressed = deflateRawSync(bombExpanded);
    // 封装头声明恰好 8 MiB，实际解压更多，用于触发运行时上限
    const bombEnv = assembleEnvelope(MAX_EXPANDED_PER_PART, bombCompressed);
    await material(directory, 'cap0.icb', goodEnv);
    await material(directory, 'cap1.icb', bombEnv);
    const manifest = {
      version: 2, kind: 'ice-bundle', name: 'cap', codec: 'deflate-raw',
      segment: 'ice-segment-v1', maxExpandedBytes: MAX_EXPANDED_PER_PART,
      parts: [
        { name: 'cap0.icb', bytes: goodEnv.length, hash: sha(goodEnv) },
        { name: 'cap1.icb', bytes: bombEnv.length, hash: sha(bombEnv) },
      ],
    };
    const manifestPath = await material(directory, 'cap.json', JSON.stringify(manifest));

    const parsed = readBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
    const scan = await inspectBundle(manifestPath, parsed, { chunk: 7, salvage: true });
    const failure = scan.failure as any;
    assert.equal(failure.issue, 'expansion-limit');
    assert.equal(failure.layer, 'limit');
    assert.equal(failure.part, 'cap1.icb');
    assert.equal(failure.limit, MAX_EXPANDED_PER_PART);
    assert.equal(scan.ledger.receipts.length, 1);
    assert.equal(scan.ledger.receipts[0].batch, 'capok');
    assert.equal(scan.segments[0].status, 'confirmed');
    assert.equal(scan.segments[1].status, 'failed');

    const strict = cliFailure('bundle', '--file', manifestPath);
    assert.equal(strict.issue, 'expansion-limit');
    assert.equal(strict.part, 'cap1.icb');

    const report = cli('bundle', '--file', manifestPath, '--salvage', 'yes');
    assert.equal(report.failure.issue, 'expansion-limit');
    assert.equal(report.confirmed.receiptCount, 1);
    assert.equal(report.confirmed.editions[0].batch, 'capok');
    assert.equal(report.segments[0].status, 'confirmed');
  });
});

test('无自定义封装的纯压缩段（v1 清单 + raw DEFLATE）同样支持跨段记录与坐标回核', async () => {
  await scratch(async directory => {
    const wb = encodeEvents(crossEvents());
    const markerAt = wb.indexOf(Buffer.from('跨段观测', 'utf8'));
    assert.ok(markerAt > 0);
    const boundary = markerAt + 1;
    const slices = [wb.subarray(0, boundary), wb.subarray(boundary)];
    const parts: { name: string; bytes: number; hash: string }[] = [];
    for (let i = 0; i < slices.length; i++) {
      const compressed = deflateRawSync(slices[i]);
      const name = `plain${i}.bin`;
      await material(directory, name, compressed);
      parts.push({ name, bytes: compressed.length, hash: sha(compressed) });
    }
    const manifestPath = await material(directory, 'plain.json', JSON.stringify({ version: 1, name: 'plain', parts }));
    const manifest = readBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
    const scan = await inspectBundle(manifestPath, manifest, { chunk: 5 });
    assert.equal(scan.failure, null);
    assert.equal(scan.ledger.receipts.length, 1);
    const beta = scan.records.find(record => record.event.kind === 'sample' && record.event.strip === 'beta')!;
    assert.equal(beta.provenance.length, 2);
    assert.deepEqual(beta.provenance.map(hit => [hit.part, hit.fileFrom, hit.fileTo]),
      [['plain0.bin', 0, parts[0].bytes], ['plain1.bin', 0, parts[1].bytes]]);
    const evidence = bundlePayloadEvidence(scan, 'cross', 'beta');
    const rebuilt = Buffer.concat(await Promise.all(evidence.provenance.map(async hit => {
      const segment = await readFile(join(directory, hit.part));
      return inflateRawSync(segment.subarray(hit.fileFrom, hit.fileTo)).subarray(hit.localFrom, hit.localTo);
    })));
    assert.deepEqual(rebuilt, Buffer.from(evidence.raw, 'utf8'));
    const cliReport = cli('bundle', '--file', manifestPath);
    assert.equal(cliReport.confirmed.receiptCount, 1);
    assert.equal(cliReport.segments[0].container.format, 'plain-deflate-raw');
  });
});

test('清单与边界参数校验、重复输出路径和游标解析', async () => {
  assert.throws(() => readBundleManifest({ version: 3, name: 'x', parts: [] }), /版本/);
  assert.throws(() => readBundleManifest({ version: 2, kind: 'nope', name: 'x', codec: 'deflate-raw',
    segment: 'ice-segment-v1', maxExpandedBytes: 8388608, parts: [] }), /压缩分段材料清单/);
  assert.throws(() => readBundleManifest({ version: 1, name: 'x', parts: [
    { name: '../evil.icb', bytes: 1, hash: 'a'.repeat(64) } ] }), /普通文件名/);
  assert.throws(() => readBundleManifest({ version: 1, name: 'x', parts: [
    { name: 'a.icb', bytes: 1, hash: 'zzzz' } ] }), /SHA-256/);
  assert.throws(() => parseSplitBytes('8388609'), /整数|范围/);
  assert.throws(() => parseSplitAt('1,bad'), /边界/);
  assert.deepEqual(parseSplitAt('30,10,30'), [10, 30]);

  await scratch(async directory => {
    const { manifestPath } = await buildCrossBundle(directory);
    await assert.rejects(packBundle({
      output: manifestPath, name: 'daily', prefix: 'seg', splitBytes: 65536,
      events: crossEvents(),
    }), /已存在/);

    const manifest = readBundleManifest(JSON.parse(await readFile(manifestPath, 'utf8')));
    const scan = await inspectBundle(manifestPath, manifest);
    const cursor = buildBundleCursor(scan, manifest);
    assert.equal(cursor.kind, 'ice-bundle-cursor');
    const reparsed = parseBundleCursor(JSON.parse(JSON.stringify(cursor)));
    assert.equal(reparsed.receipts, 1);
    assert.equal(reparsed.segments.length, 2);
    assert.throws(() => parseBundleCursor({ ...cursor, version: 2 }), /恢复记录/);
    const check = checkBundleCursor(cursor, scan, manifest);
    assert.equal(check.matched, true);
    assert.deepEqual(check.differences, []);
    assert.equal(canonicalManifestDigest(manifest).length, 64);

    const view = bundleReport(scan);
    assert.equal((view.confirmed as any).recordCount, 4);
    assert.ok(JSON.stringify(view).includes('跨段观测'));
    assert.equal(locateExpanded(scan.spans, 0, 1).length, 1);
  });
});
