// 压缩分段材料（ice-bundle）的结构化错误。
// 所有位置均为字节偏移：offset 是出错段文件内的精确位置，
// compressedOffset 是该段在“分段文件拼接坐标”中的起点。

export type BundleLayer =
  | 'manifest'
  | 'container'
  | 'compression'
  | 'limit'
  | 'wire'
  | 'protocol'
  | 'cursor';

export interface BundleFaultReport {
  layer: BundleLayer;
  issue: string;
  part: string | null;
  index: number | null;
  offset: number;
  compressedOffset: number | null;
  message: string;
  [key: string]: unknown;
}

export class BundleFault extends Error {
  /** 该段文件在“分段文件拼接坐标”中的起点，由扫描器填入。 */
  compressedOffset: number | null = null;

  constructor(
    readonly layer: BundleLayer,
    readonly issue: string,
    readonly part: string | null,
    readonly index: number | null,
    readonly offset: number,
    readonly detail: Record<string, unknown> = {},
  ) {
    const where = part ? `：${part} @${offset}` : ` @${offset}`;
    super(issue + where);
    this.name = 'BundleFault';
  }

  report(): BundleFaultReport {
    return {
      layer: this.layer,
      issue: this.issue,
      part: this.part,
      index: this.index,
      offset: this.offset,
      compressedOffset: this.compressedOffset,
      message: this.message,
      ...this.detail,
    };
  }
}

export function bundleFaultReport(error: unknown): BundleFaultReport | null {
  if (error instanceof BundleFault) return error.report();
  return null;
}
