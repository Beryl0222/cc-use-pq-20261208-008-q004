import { createInflateRaw, createGunzip, createInflate } from 'node:zlib';

// 每个压缩段展开后的硬上限：8 MiB。
export const MAX_EXPANDED_PER_PART = 8 * 1024 * 1024;

export class ExpansionLimit extends Error {
  constructor(readonly expanded: number, readonly limit: number) {
    super(`展开超过每段 ${limit} 字节上限，已产出 ${expanded} 字节`);
    this.name = 'ExpansionLimit';
  }
}

interface BoundedResult {
  bytes: Buffer;
  limited: boolean;
}

type InflateMode = 'raw' | 'gzip' | 'zlib';

function createInflater(mode: InflateMode) {
  if (mode === 'gzip') return createGunzip();
  if (mode === 'zlib') return createInflate();
  return createInflateRaw();
}

// 流式解压并严格计数输出字节。
// 超过 limit 时：strict=true 抛出 ExpansionLimit；
// strict=false 截断到 limit 并返回 limited=true（供损坏段的尽力观测）。
function inflate(input: Buffer, limit: number, strict: boolean, mode: InflateMode = 'raw'): Promise<BoundedResult> {
  return new Promise((resolve, reject) => {
    const inflator = createInflater(mode);
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (result: BoundedResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      inflator.destroy();
      reject(error);
    };
    inflator.on('data', (chunk: Buffer) => {
      if (settled) return;
      const room = limit - total;
      if (chunk.length <= room) {
        chunks.push(chunk);
        total += chunk.length;
        return;
      }
      // 本块会越过上限
      const head = chunk.subarray(0, Math.max(0, room));
      if (head.length) chunks.push(Buffer.from(head));
      total = limit;
      if (strict) {
        fail(new ExpansionLimit(limit + chunk.length - room, limit));
      } else {
        inflator.destroy();
        finish({ bytes: Buffer.concat(chunks, total), limited: true });
      }
    });
    inflator.on('end', () => finish({ bytes: Buffer.concat(chunks, total), limited: false }));
    inflator.on('error', fail);
    inflator.end(input);
  });
}

export function inflateRawBounded(input: Buffer, limit = MAX_EXPANDED_PER_PART): Promise<Buffer> {
  return inflate(input, limit, true, 'raw').then(result => result.bytes);
}

export function inflateRawPartial(input: Buffer, limit = MAX_EXPANDED_PER_PART): Promise<BoundedResult> {
  return inflate(input, limit, false, 'raw');
}

// 无自定义封装的纯压缩段：先按 raw DEFLATE 尝试，再回退 gzip/zlib 包装。
export async function inflatePlainBounded(input: Buffer, limit = MAX_EXPANDED_PER_PART): Promise<{ bytes: Buffer; mode: InflateMode }> {
  try {
    return { bytes: await inflate(input, limit, true, 'raw').then(r => r.bytes), mode: 'raw' };
  } catch (error) {
    if (error instanceof ExpansionLimit) throw error;
  }
  try {
    return { bytes: await inflate(input, limit, true, 'gzip').then(r => r.bytes), mode: 'gzip' };
  } catch (error) {
    if (error instanceof ExpansionLimit) throw error;
    return { bytes: await inflate(input, limit, true, 'zlib').then(r => r.bytes), mode: 'zlib' };
  }
}
