// @vitest-environment jsdom
//
// 往对话里放一张图。这里钉四件"错了不会报错、只会悄悄少发一张图"的事:
//  ① 缩放算的是**长边**、比例不变、比上限小的不放大 —— 算错的表现是图糊了或者传得巨慢,
//     而两者都不会有任何报错;
//  ② `ids()` **只给传完的那几张** —— 这条是这个文件里最重要的:漏发一张图的表现是
//     "我明明选了三张,她只看见一张",而屏幕上一切正常;
//  ③ 一张失败不牵连别的(每张各自压、各自传);
//  ④ 传到一半被删掉:回来时不能再往一个已经不在列表里的项上写状态,也不能留下没人
//     revoke 的 object URL(那就是内存泄漏)。

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Attachments, fitSize, MAX_EDGE, pastedImages } from './attach'

vi.mock('./net', () => ({ loadAuth: () => ({ origin: 'https://x', token: 'T', deviceId: 'd1' }) }))

describe('缩放', () => {
  it('按长边缩,比例不变', () => {
    expect(fitSize(4032, 3024)).toEqual({ w: 1568, h: 1176 })
    expect(fitSize(3024, 4032)).toEqual({ w: 1176, h: 1568 })
  })

  // ★ 比上限小的**不放大**:一张 200px 的图拉到 1568 只会变糊、体积还更大。
  it('本来就小的原样留着', () => {
    expect(fitSize(200, 120)).toEqual({ w: 200, h: 120 })
    expect(fitSize(MAX_EDGE, 10)).toEqual({ w: MAX_EDGE, h: 10 })
  })

  // ★ 极端长条缩完短边会是 0,而 0 宽的 canvas 画出来是空白 —— 兜到 1。
  it('极端长条的短边不会缩成 0', () => {
    expect(fitSize(4000, 3).h).toBe(1)
  })

  it('读不出尺寸就说 0(调用方据此拒掉这张)', () => {
    expect(fitSize(0, 0)).toEqual({ w: 0, h: 0 })
    expect(fitSize(Number.NaN, 10)).toEqual({ w: 0, h: 0 })
  })
})

/** 一份假剪贴板。jsdom 的 DataTransfer 构造不出带 file 的 items,所以按接口捏一个。 */
function clipboard(opts: { text?: string; items?: Array<{ kind: string; type: string; file?: File | null }> }): DataTransfer {
  return {
    getData: (t: string) => (t === 'text/plain' ? (opts.text ?? '') : ''),
    items: (opts.items ?? []).map((i) => ({ kind: i.kind, type: i.type, getAsFile: () => i.file ?? null }))
  } as unknown as DataTransfer
}

const png = (name = 'p.png'): File => new File(['x'], name, { type: 'image/png' })

describe('粘贴', () => {
  it('剪贴板里只有图 → 把那几张给出来', () => {
    const a = png('a.png')
    const b = png('b.png')
    const got = pastedImages(
      clipboard({ items: [{ kind: 'file', type: 'image/png', file: a }, { kind: 'file', type: 'image/jpeg', file: b }] })
    )
    expect(got).toEqual([a, b])
  })

  // ★ 这条是这组里最重要的:从网页复制一段带图的富文本,剪贴板里**同时**有字和图 ——
  //   那时人想粘的是字。判成"发图"会当场吃掉一整段文字,而输入框里什么都没出现。
  it('同时有文字 → 一张都不取(那一下让给默认的文本粘贴)', () => {
    expect(
      pastedImages(clipboard({ text: '一段话', items: [{ kind: 'file', type: 'image/png', file: png() }] }))
    ).toEqual([])
  })

  // ★ Safari 会挂一个**空的** text/plain 上来。判据要是"types 里有没有它",截图粘贴就会被
  //   这条误伤成"有文字",一张都加不进来 —— 而那正是这个功能的主路。
  it('空白的 text/plain 不算文字', () => {
    expect(pastedImages(clipboard({ text: '   \n', items: [{ kind: 'file', type: 'image/png', file: png() }] }))).toHaveLength(1)
  })

  it('不是图的附件不要(粘一个 .zip 不该变成发图)', () => {
    expect(pastedImages(clipboard({ items: [{ kind: 'file', type: 'application/zip', file: png('x.zip') }] }))).toEqual([])
    // string 类型的项也不是文件 —— 它是 text/html 那一半
    expect(pastedImages(clipboard({ items: [{ kind: 'string', type: 'text/html' }] }))).toEqual([])
  })

  it('压根没有剪贴板数据也不炸', () => {
    expect(pastedImages(null)).toEqual([])
    expect(pastedImages(undefined)).toEqual([])
  })
})

/** jsdom 没有 canvas/decode,把 attach.ts 用到的那几样最小地补上。 */
function stubImaging(opts: { decode?: () => Promise<void> } = {}): { revoked: string[] } {
  const revoked: string[] = []
  let n = 0
  URL.createObjectURL = vi.fn(() => `blob:${++n}`)
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u))
  Object.defineProperty(HTMLImageElement.prototype, 'decode', {
    configurable: true,
    value: opts.decode ?? (async function (this: HTMLImageElement) {})
  })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 2000 })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, get: () => 1000 })
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ drawImage: vi.fn() })) as unknown as typeof HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.toBlob = function (cb: BlobCallback): void {
    cb(new Blob(['JPEGBYTES'], { type: 'image/jpeg' }))
  }
  return { revoked }
}

const aFile = (name = 'a.heic'): File => new File(['x'], name, { type: 'image/heic' })
/** 队列里所有在飞的 promise 都落地(压缩两跳、上传两跳,给足)。 */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve()
}

describe('待发队列', () => {
  beforeEach(() => {
    stubImaging()
  })

  it('传完之前 ids() 是空的,传完才给 —— 而且 busy() 说得出"还在传"', async () => {
    let release: (v: unknown) => void = () => {}
    const held = new Promise((ok) => (release = ok))
    globalThis.fetch = vi.fn(async () => {
      await held
      return new Response(JSON.stringify({ id: 'abc.jpg' }), { status: 200 })
    }) as typeof fetch

    const a = new Attachments(() => {})
    a.add([aFile()])
    await settle()
    // ★ 这一刻图已经在屏幕上了(有缩略图),但**发不得** —— 发出去就会漏掉它。
    expect(a.list()[0]?.state).toBe('uploading')
    expect(a.busy()).toBe(true)
    expect(a.ids()).toEqual([])

    release(null)
    await settle()
    expect(a.busy()).toBe(false)
    expect(a.ids()).toEqual(['abc.jpg'])
  })

  it('上传时带令牌、方法是 POST、body 是压完那份 JPEG', async () => {
    const calls: Array<[string, RequestInit]> = []
    globalThis.fetch = vi.fn(async (url: string, init: RequestInit) => {
      calls.push([String(url), init])
      return new Response(JSON.stringify({ id: 'abc.jpg' }), { status: 200 })
    }) as unknown as typeof fetch

    const a = new Attachments(() => {})
    a.add([aFile()])
    await settle()
    expect(calls[0]?.[0]).toBe('./img')
    expect(calls[0]?.[1].method).toBe('POST')
    expect((calls[0]?.[1].headers as Record<string, string>)['authorization']).toBe('Bearer T')
    // ★ 发的是**归一之后**的 JPEG,不是相册里那张 HEIC —— 直传 HEIC 会被服务端 415 拒。
    expect((calls[0]?.[1].headers as Record<string, string>)['content-type']).toBe('image/jpeg')
  })

  // ★ 服务端那句话是给人看的(「这张图太大了」),要原样带到屏幕上 —— 换成 "500" 就没人知道
  //   该怎么办了。
  it('传失败:留下原话,而且这张不会被发出去', async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: '这张图太大了。' }), { status: 413 })
    ) as typeof fetch

    const a = new Attachments(() => {})
    a.add([aFile()])
    await settle()
    const one = a.list()[0]
    expect(one?.state).toBe('failed')
    expect(one?.state === 'failed' && one.error).toBe('这张图太大了。')
    expect(a.ids()).toEqual([])
    expect(a.busy()).toBe(false)
  })

  it('一张失败不牵连别的', async () => {
    let n = 0
    globalThis.fetch = vi.fn(async () =>
      ++n === 1 ? new Response('{}', { status: 415 }) : new Response(JSON.stringify({ id: 'ok.jpg' }), { status: 200 })
    ) as typeof fetch

    const a = new Attachments(() => {})
    a.add([aFile('1.heic'), aFile('2.heic')])
    await settle()
    expect(a.list().map((x) => x.state)).toEqual(['failed', 'ready'])
    expect(a.ids()).toEqual(['ok.jpg'])
  })

  // ★ 传到一半被删掉:回来那一下不能再往一个已经不在列表里的项上写状态(否则它会"复活"
  //   进 ids(),发出去一张你刚删掉的图)。
  it('传一半被删掉:不会复活', async () => {
    let release: (v: unknown) => void = () => {}
    const held = new Promise((ok) => (release = ok))
    globalThis.fetch = vi.fn(async () => {
      await held
      return new Response(JSON.stringify({ id: 'abc.jpg' }), { status: 200 })
    }) as typeof fetch

    const a = new Attachments(() => {})
    a.add([aFile()])
    await settle()
    a.remove(a.list()[0]!.key)
    release(null)
    await settle()
    expect(a.list()).toHaveLength(0)
    expect(a.ids()).toEqual([])
  })

  // ★ object URL 不还回去就是内存泄漏 —— 一次会话里选十几张图是常事。
  it('删掉 / 发出去之后,object URL 都还了回去', async () => {
    const { revoked } = stubImaging()
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'abc.jpg' }), { status: 200 })) as typeof fetch

    const a = new Attachments(() => {})
    a.add([aFile()])
    await settle()
    const url = a.list()[0]!.url
    a.clear()
    expect(revoked).toContain(url)
  })

  it('最多八张', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ id: 'abc.jpg' }), { status: 200 })) as typeof fetch
    const a = new Attachments(() => {})
    a.add(Array.from({ length: 12 }, (_, i) => aFile(`${i}.heic`)))
    expect(a.list()).toHaveLength(8)
  })
})
