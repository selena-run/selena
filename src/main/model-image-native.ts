// model-image.ts 的解码 / 缩放层:主进程里用 Electron 的 nativeImage。单独一个文件,让 model-image.ts 不依赖 electron。
import { nativeImage } from 'electron'
import type { ImageCodec } from './model-image'
import { prepareModelImage, type ModelImage } from './model-image'

export const nativeImageCodec: ImageCodec = {
  size(buf) {
    const img = nativeImage.createFromBuffer(buf)
    return img.isEmpty() ? null : img.getSize()
  },
  toJpeg(buf, maxEdge) {
    const img = nativeImage.createFromBuffer(buf)
    if (img.isEmpty()) return Buffer.alloc(0)
    const { width, height } = img.getSize()
    const scaled = Math.max(width, height) > maxEdge ? img.resize(width >= height ? { width: maxEdge } : { height: maxEdge }) : img
    return scaled.toJPEG(80)
  }
}

export function prepareImage(raw: Buffer): ModelImage | { error: string } {
  return prepareModelImage(raw, nativeImageCodec)
}
