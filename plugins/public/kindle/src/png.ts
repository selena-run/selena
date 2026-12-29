// 给 Kindle 的那张图:600×800、8-bit 灰度(PNG color type 0)、16 级灰、白底不透明。
// 规格见 ../README.md §3.1;设备端 device/dash/show.sh 按同样几条校验,不合规不上屏。
//
// 不用 pngjs 之类的库:灰度 PNG 只要 IHDR + 一段 deflate + IEND,node:zlib 自带 deflate 和 crc32,
// 二十行写完,产物里少一个依赖。

import { crc32, deflateSync } from 'node:zlib'

export const KINDLE_W = 600
export const KINDLE_H = 800
/** 16 级灰的步长:0, 17, 34, …, 255。 */
export const GRAY_STEP = 17

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
/** IEND 块的 12 个字节(长度 0 + 'IEND' + 固定 CRC)。show.sh 拿文件最后 12 字节比这一串,判有没有被截断。 */
const IEND = Buffer.from('0000000049454e44ae426082', 'hex')

/**
 * RGBA(resvg 的输出)→ 16 级灰。先按 alpha 合到白底上(背景没铺满时也不会出现黑块),
 * 再按 ITU-R 601 算亮度(同 Pillow 的 `convert('L')`),最后就近量化到 17 的倍数。
 */
export function rgbaToGray16(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const n = width * height
  if (rgba.length !== n * 4) throw new Error(`RGBA 长度 ${rgba.length} 对不上 ${width}×${height}`)
  const out = new Uint8Array(n)
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const a = rgba[j + 3] / 255
    const r = rgba[j] * a + 255 * (1 - a)
    const g = rgba[j + 1] * a + 255 * (1 - a)
    const b = rgba[j + 2] * a + 255 * (1 - a)
    const l = (r * 299 + g * 587 + b * 114) / 1000
    out[i] = Math.round(l / GRAY_STEP) * GRAY_STEP
  }
  return out
}

/**
 * Kindle 怎么放(README §3.4)。设备感知不到方向,存在设备上的 `state/orientation`,按键或 Selena 里改。
 *  · portrait:竖放,键盘在下;
 *  · landscape_left:逆时针转 90°(原来的顶边朝左),键盘在右;
 *  · landscape_right:顺时针转 90°(原来的顶边朝右),键盘在左。
 */
export type Orientation = 'portrait' | 'landscape_left' | 'landscape_right'
export const ORIENTATIONS: readonly Orientation[] = ['portrait', 'landscape_left', 'landscape_right']

/**
 * 横版灰度图(w×h,w > h)转成帧缓冲那样的竖图(h×w),转完放在 `o` 那个方向上看是正的。
 * 推法(帧缓冲坐标 x 向右、y 向下;横版 u 向右、v 向下):
 *  · landscape_left:机器逆时针转后,帧缓冲的 x 轴朝上、y 轴朝右 → u = y,v = h−1−x;
 *  · landscape_right:顺时针转后,x 轴朝下、y 轴朝左 → u = w−1−y,v = x。
 */
export function rotateToDevice(gray: Uint8Array, w: number, h: number, o: Exclude<Orientation, 'portrait'>): Uint8Array {
  if (gray.length !== w * h) throw new Error(`灰度长度 ${gray.length} 对不上 ${w}×${h}`)
  const out = new Uint8Array(w * h)
  for (let y = 0; y < w; y++) {
    for (let x = 0; x < h; x++) {
      out[y * h + x] = o === 'landscape_left' ? gray[(h - 1 - x) * w + y] : gray[x * w + (w - 1 - y)]
    }
  }
  return out
}

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
  return Buffer.concat([head, data, crc])
}

/**
 * 8-bit 灰度 PNG。每行前面的过滤字节用 Up(2):看板大片是白底和横线,上下行相同的地方差值全 0,
 * deflate 压得比不过滤小一截。
 */
export function encodeGray8(gray: Uint8Array, width: number, height: number): Buffer {
  if (gray.length !== width * height) throw new Error(`灰度长度 ${gray.length} 对不上 ${width}×${height}`)
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // 位深
  ihdr[9] = 0 // color type 0 = 灰度,不带 alpha
  ihdr[10] = 0 // 压缩方法
  ihdr[11] = 0 // 过滤方法
  ihdr[12] = 0 // 不隔行
  const raw = Buffer.alloc((width + 1) * height)
  for (let y = 0; y < height; y++) {
    const o = y * (width + 1)
    raw[o] = 2
    const row = y * width
    for (let x = 0; x < width; x++) raw[o + 1 + x] = (gray[row + x] - (y ? gray[row - width + x] : 0)) & 0xff
  }
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), IEND])
}

/**
 * 按 show.sh 的那几条查一遍(签名、600×800、位深 8、color type 0、以 IEND 结尾)。合规回 null,
 * 否则回原因 —— 文案对齐 show.sh 的 `invalid <原因>`,推之前在 Mac 这边先拦,不用等设备回话。
 * `needW/needH` 只给横版预览图(800×600,不上设备)用。
 */
export function checkKindlePng(png: Uint8Array, needW = KINDLE_W, needH = KINDLE_H): string | null {
  const b = Buffer.from(png.buffer, png.byteOffset, png.byteLength)
  if (b.length < 33 + 12 || !b.subarray(0, 8).equals(SIG)) return 'not-png'
  const w = b.readUInt32BE(16)
  const h = b.readUInt32BE(20)
  if (w !== needW || h !== needH) return `size ${w}x${h} (need ${needW}x${needH})`
  if (b[24] !== 8 || b[25] !== 0) return `mode bitdepth=${b[24]} colortype=${b[25]} (need 8bit gray)`
  if (!b.subarray(b.length - 12).equals(IEND)) return 'truncated (no IEND)'
  return null
}
