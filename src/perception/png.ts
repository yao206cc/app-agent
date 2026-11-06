/**
 * 从 PNG 头读宽高（不引第三方图片库：AGENTS §6 不许新增依赖）。
 *
 * PNG 结构：8 字节签名 + IHDR 块（长度 4 + 'IHDR' 4 + width 4 + height 4，大端）。
 */
export interface PngSize {
  width: number;
  height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function readPngSize(buffer: Buffer): PngSize | null {
  if (buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

