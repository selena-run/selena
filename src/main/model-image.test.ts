import { describe, expect, it, vi } from 'vitest'
import { MODEL_IMAGE_MAX_BYTES, MODEL_IMAGE_MAX_EDGE, MODEL_IMAGE_REJECT_BYTES, prepareModelImage, promptWithImages, sniffImageMime, type ImageCodec } from './model-image'

const pad = (head: number[], n = 64): Buffer => Buffer.concat([Buffer.from(head), Buffer.alloc(n)])
const PNG = (n = 64): Buffer => pad([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], n)

function codec(size: { width: number; height: number } | null, jpeg = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3])): ImageCodec & { toJpeg: ReturnType<typeof vi.fn> } {
  return { size: () => size, toJpeg: vi.fn(() => jpeg) }
}

describe('sniffImageMime — 认内容不认扩展名', () => {
  it('四种认得出;HTML 错误页 / 太短的回 null', () => {
    expect(sniffImageMime(PNG())).toBe('image/png')
    expect(sniffImageMime(pad([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
    expect(sniffImageMime(pad([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe('image/gif')
    expect(sniffImageMime(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(8)]))).toBe('image/webp')
    expect(sniffImageMime(Buffer.from('<!doctype html><html><body>502 Bad Gateway'))).toBeNull()
    expect(sniffImageMime(Buffer.from([0xff, 0xd8]))).toBeNull()
  })
})

describe('prepareModelImage', () => {
  it('小图原样:类型按魔数、不重编码', () => {
    const c = codec({ width: 800, height: 600 })
    const raw = PNG()
    expect(prepareModelImage(raw, c)).toEqual({ mediaType: 'image/png', base64: raw.toString('base64'), bytes: raw.length })
    expect(c.toJpeg).not.toHaveBeenCalled()
  })

  it('长边超了 → 缩成 JPEG(按上限边长调)', () => {
    const c = codec({ width: 4000, height: 3000 })
    const r = prepareModelImage(PNG(), c)
    expect(r).toMatchObject({ mediaType: 'image/jpeg', bytes: 6 })
    expect(c.toJpeg).toHaveBeenCalledWith(expect.any(Buffer), MODEL_IMAGE_MAX_EDGE)
  })

  it('尺寸不大但字节超了 → 也重编码', () => {
    const c = codec({ width: 100, height: 100 })
    expect(prepareModelImage(PNG(MODEL_IMAGE_MAX_BYTES + 10), c)).toMatchObject({ mediaType: 'image/jpeg' })
  })

  it('每种不行都回一句原因,不回半成品', () => {
    expect(prepareModelImage(Buffer.alloc(0), codec({ width: 1, height: 1 }))).toEqual({ error: '是个空文件' })
    expect(prepareModelImage(Buffer.from('<!doctype html> 502 Bad Gateway'), codec({ width: 1, height: 1 }))).toMatchObject({ error: expect.stringContaining('认不出') })
    expect(prepareModelImage(PNG(), codec(null))).toMatchObject({ error: expect.stringContaining('解不开') })
    expect(prepareModelImage(PNG(MODEL_IMAGE_REJECT_BYTES + 1), codec({ width: 1, height: 1 }))).toMatchObject({ error: expect.stringContaining('太大') })
    expect(prepareModelImage(PNG(), codec({ width: 5000, height: 10 }, Buffer.alloc(0)))).toMatchObject({ error: expect.stringContaining('解不开') })
    expect(prepareModelImage(PNG(), codec({ width: 5000, height: 10 }, Buffer.alloc(MODEL_IMAGE_MAX_BYTES + 1)))).toMatchObject({ error: expect.stringContaining('缩过之后还是太大') })
  })

  it('codec 抛了当解不开', () => {
    const c: ImageCodec = {
      size: () => {
        throw new Error('boom')
      },
      toJpeg: () => Buffer.alloc(0)
    }
    expect(prepareModelImage(PNG(), c)).toMatchObject({ error: expect.stringContaining('解不开') })
  })
})

describe('promptWithImages', () => {
  it('没图 = 原样字符串', () => {
    expect(promptWithImages('问', [])).toBe('问')
  })

  it('有图 = 一条用户消息:文字在前,图按顺序成 Anthropic 的 base64 块', async () => {
    const it2 = promptWithImages('问', [
      { mediaType: 'image/png', base64: 'AAA', bytes: 3 },
      { mediaType: 'image/jpeg', base64: 'BBB', bytes: 3 }
    ]) as AsyncIterable<{ message: { content: unknown[] } }>
    const msgs = []
    for await (const m of it2) msgs.push(m)
    expect(msgs).toHaveLength(1)
    expect(msgs[0]!.message.content).toEqual([
      { type: 'text', text: '问' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAA' } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'BBB' } }
    ])
  })
})
