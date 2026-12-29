import { describe, it, expect, vi } from 'vitest'
import { fetchRemoteImageWith, REMOTE_IMAGE_MAX_BYTES } from './remote-image'

function res(body: Uint8Array[] | null, headers: Record<string, string>, status = 200): Response {
  const stream =
    body &&
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const b of body) c.enqueue(b)
        c.close()
      }
    })
  return new Response(stream, { status, headers })
}

describe('远程图代取(main/remote-image.ts)', () => {
  it('image/* 收下,回 base64 + mime + 字节数', async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) => res([new Uint8Array([1, 2]), new Uint8Array([3])], { 'content-type': 'image/png; charset=x' }))
    const r = await fetchRemoteImageWith(f, 'https://x.test/a.png')
    expect(r).toEqual({ dataBase64: Buffer.from([1, 2, 3]).toString('base64'), mime: 'image/png', size: 3 })
    expect(f.mock.calls[0][1]).toMatchObject({ credentials: 'omit', redirect: 'follow' })
  })

  it('★ 不是图片(按 Content-Type)⇒ null:这条路不能拿来读任意接口', async () => {
    for (const ct of ['application/json', 'text/html', '']) {
      const f = vi.fn(async () => res([new Uint8Array([1])], ct ? { 'content-type': ct } : {}))
      expect(await fetchRemoteImageWith(f, 'https://x.test/a'), ct).toBeNull()
    }
  })

  it('★ 只认 http/https,别的 scheme 连请求都不发', async () => {
    const f = vi.fn(async () => res([new Uint8Array([1])], { 'content-type': 'image/png' }))
    for (const u of ['file:///etc/passwd', 'data:image/png;base64,AA==', 'javascript:alert(1)', 'selena-img://x', 'not a url'])
      expect(await fetchRemoteImageWith(f, u), u).toBeNull()
    expect(f).not.toHaveBeenCalled()
  })

  it('超过 10 MB:声明了长度的当场拒;没声明的边读边数,超了就断', async () => {
    const big = vi.fn(async () =>
      res([new Uint8Array(1)], { 'content-type': 'image/png', 'content-length': String(REMOTE_IMAGE_MAX_BYTES + 1) })
    )
    expect(await fetchRemoteImageWith(big, 'https://x.test/a.png')).toBeNull()
    const chunk = new Uint8Array(4 * 1024 * 1024)
    const stream = vi.fn(async () => res([chunk, chunk, chunk], { 'content-type': 'image/png' }))
    expect(await fetchRemoteImageWith(stream, 'https://x.test/a.png')).toBeNull()
    const ok = vi.fn(async () => res([chunk, chunk], { 'content-type': 'image/png' }))
    expect((await fetchRemoteImageWith(ok, 'https://x.test/a.png'))?.size).toBe(8 * 1024 * 1024)
  })

  it('404 / 网络错误 ⇒ null,不抛', async () => {
    expect(await fetchRemoteImageWith(vi.fn(async () => res([], { 'content-type': 'image/png' }, 404)), 'https://x.test/a.png')).toBeNull()
    expect(
      await fetchRemoteImageWith(
        vi.fn(async () => {
          throw new Error('ECONNRESET')
        }),
        'https://x.test/a.png'
      )
    ).toBeNull()
  })
})
