import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync, readFileSync, utimesSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createHash } from 'crypto'

let userData = ''
/** 下一次 showOpenDialog 的返回(测选择器那条路:扩展名过滤 + 落盘)。 */
let dialogPick: string[] = []
let lastDialogOpts: { filters?: { extensions: string[] }[] } = {}
vi.mock('electron', () => ({
  app: { getPath: (_k: string) => userData },
  dialog: {
    showOpenDialog: (_win: unknown, opts: { filters?: { extensions: string[] }[] }) => {
      lastDialogOpts = opts
      return Promise.resolve({ canceled: dialogPick.length === 0, filePaths: dialogPick })
    }
  },
  protocol: {
    handle: (_scheme: string, fn: (req: { url: string }) => Promise<Response>) => {
      protocolHandler = fn
    }
  }
}))
/** registerImageProtocol 交给 protocol.handle 的那个处理函数。 */
let protocolHandler: ((req: { url: string }) => Promise<Response>) | null = null
// 透传的 readFileSync —— 只为数「selena-img:// 有没有在主线程上同步读文件」(P10)。
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs')>()
  return { ...real, readFileSync: vi.fn(real.readFileSync) }
})

import * as fsMod from 'fs'
import { saveImages, gcImages, pickImageFile, pickBackgroundImage, registerImageProtocol } from './images'

const imagesDir = (): string => join(userData, 'images')
const b64 = (s: string): string => Buffer.from(s).toString('base64')
const sha = (s: string): string => createHash('sha256').update(Buffer.from(s)).digest('hex')
/** gcImages 现在放过 10 分钟以内的文件(见 images.ts 的 GC_GRACE_MS)——测"真孤儿会被清"
 *  时得先把文件的 mtime 拨到窗口以外,不然测的其实是宽限期,不是清理本身。 */
const ageFile = (id: string): void => {
  const old = new Date(Date.now() - 11 * 60 * 1000)
  utimesSync(join(imagesDir(), id), old, old)
}

beforeEach(() => {
  userData = mkdtempSync(join(tmpdir(), 'selena-img-'))
  dialogPick = []
  lastDialogOpts = {}
})
afterEach(() => {
  rmSync(userData, { recursive: true, force: true })
})

describe('saveImages — content addressing', () => {
  it('persists a valid image and returns a content-addressed ref', () => {
    const [ref] = saveImages([{ mediaType: 'image/png', dataBase64: b64('PNGDATA') }])
    expect(ref).toEqual({ mediaType: 'image/png', id: `${sha('PNGDATA')}.png` })
    expect(readFileSync(join(imagesDir(), ref!.id), 'utf8')).toBe('PNGDATA')
  })

  it('maps each media type to the right extension', () => {
    expect(saveImages([{ mediaType: 'image/jpeg', dataBase64: b64('j') }])[0]?.id).toMatch(/\.jpg$/)
    expect(saveImages([{ mediaType: 'image/webp', dataBase64: b64('w') }])[0]?.id).toMatch(/\.webp$/)
    expect(saveImages([{ mediaType: 'image/gif', dataBase64: b64('g') }])[0]?.id).toMatch(/\.gif$/)
  })

  it('deduplicates identical content to one id + one file on disk', () => {
    const a = saveImages([{ mediaType: 'image/png', dataBase64: b64('SAME') }])[0]
    const b = saveImages([{ mediaType: 'image/png', dataBase64: b64('SAME') }])[0]
    expect(a?.id).toBe(b?.id)
    expect(readdirSync(imagesDir()).filter((f) => f.endsWith('.png'))).toHaveLength(1)
  })

  it('rejects unsupported media types (returns a null slot, writes nothing)', () => {
    // SVG 默认就是"不支持"——只有显式 allowSvg 的调用方(头像)能存,见下一组。
    expect(saveImages([{ mediaType: 'image/svg+xml', dataBase64: b64('<svg/>') }])).toEqual([null])
    expect(saveImages([{ mediaType: 'text/plain', dataBase64: b64('x') }])).toEqual([null])
    expect(readdirSync(imagesDir())).toHaveLength(0)
  })

  it('rejects empty and oversize (>20MB) payloads', () => {
    expect(saveImages([{ mediaType: 'image/png', dataBase64: '' }])).toEqual([null])
    const huge = Buffer.alloc(21 * 1024 * 1024, 1).toString('base64')
    expect(saveImages([{ mediaType: 'image/png', dataBase64: huge }])).toEqual([null])
  })

  it('coerces malformed input: non-array → [], junk entries → null slots, preserving order', () => {
    expect(saveImages('nope')).toEqual([])
    const out = saveImages([null, { mediaType: 'image/png', dataBase64: b64('ok') }, { mediaType: 'image/png' }])
    expect(out[0]).toBeNull()
    expect(out[1]).not.toBeNull()
    expect(out[2]).toBeNull()
  })
})

describe('saveImages — SVG(仅 allowSvg 的调用方,头像)', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>'

  it('persists an SVG as a .svg sidecar when allowSvg is set', () => {
    const [ref] = saveImages([{ mediaType: 'image/svg+xml', dataBase64: b64(svg) }], { allowSvg: true })
    expect(ref).toEqual({ mediaType: 'image/svg+xml', id: `${sha(svg)}.svg` })
    expect(readFileSync(join(imagesDir(), ref!.id), 'utf8')).toBe(svg)
  })

  it('still rejects it without allowSvg —— 对话图片走的是那条路,SVG 发给模型 API 会被拒', () => {
    expect(saveImages([{ mediaType: 'image/svg+xml', dataBase64: b64(svg) }])).toEqual([null])
    expect(readdirSync(imagesDir())).toHaveLength(0)
  })

  it('rejects a file that is not actually SVG (选错文件 → 早说不行,而不是存下来显示成空白)', () => {
    expect(saveImages([{ mediaType: 'image/svg+xml', dataBase64: b64('<html><body>nope</body></html>') }], { allowSvg: true })).toEqual([null])
    expect(readdirSync(imagesDir())).toHaveLength(0)
  })

  it('allowSvg 不会顺带放开别的类型', () => {
    expect(saveImages([{ mediaType: 'text/plain', dataBase64: b64('x') }], { allowSvg: true })).toEqual([null])
  })

  it('gcImages 认得 .svg,不会把在用的头像扫掉', () => {
    const ref = saveImages([{ mediaType: 'image/svg+xml', dataBase64: b64(svg) }], { allowSvg: true })[0]!
    const orphan = saveImages([{ mediaType: 'image/svg+xml', dataBase64: b64(svg.replace('r="8"', 'r="7"')) }], { allowSvg: true })[0]!
    ageFile(orphan.id)
    gcImages({ butler: { profile: { avatar: { kind: 'image', id: ref.id } } } })
    expect(existsSync(join(imagesDir(), ref.id))).toBe(true)
    expect(existsSync(join(imagesDir(), orphan.id))).toBe(false)
  })
})

describe('pickImageFile — 选择器那条路(头像收 SVG,背景图不收)', () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8"/></svg>'
  const win = {} as never

  it('头像(allowSvg)把 svg 列进对话框过滤器,并按 image/svg+xml 存下来', async () => {
    const src = join(userData, 'face.svg')
    writeFileSync(src, svg)
    dialogPick = [src]
    const ref = await pickImageFile(win, '选择头像', { allowSvg: true })
    expect(lastDialogOpts.filters?.[0].extensions).toContain('svg')
    expect(ref).toEqual({ mediaType: 'image/svg+xml', id: `${sha(svg)}.svg` })
  })

  it('背景图不列 svg,选到 .svg 也存不进去', async () => {
    const src = join(userData, 'wall.svg')
    writeFileSync(src, svg)
    dialogPick = [src]
    expect(await pickBackgroundImage(win)).toBeNull()
    expect(lastDialogOpts.filters?.[0].extensions).not.toContain('svg')
  })

  it('取消 → null,不写任何文件', async () => {
    dialogPick = []
    expect(await pickImageFile(win, '选择头像', { allowSvg: true })).toBeNull()
    expect(existsSync(imagesDir())).toBe(false)
  })

  it('挂着 .svg 名字的非 SVG 文件被拒(内容嗅探)', async () => {
    const src = join(userData, 'fake.svg')
    writeFileSync(src, '<html><body>nope</body></html>')
    dialogPick = [src]
    expect(await pickImageFile(win, '选择头像', { allowSvg: true })).toBeNull()
  })
})

describe('gcImages — unreferenced sweep', () => {
  it('deletes sidecar files not referenced anywhere in the state, keeps referenced ones', () => {
    const keep = saveImages([{ mediaType: 'image/png', dataBase64: b64('KEEP') }])[0]!
    const drop = saveImages([{ mediaType: 'image/png', dataBase64: b64('DROP') }])[0]!
    ageFile(drop.id)
    // A non-image file must never be touched.
    writeFileSync(join(imagesDir(), 'unrelated.dat'), 'x')

    gcImages({ tabs: [{ log: [{ imageData: [{ mediaType: 'image/png', id: keep.id }] }] }] })

    expect(existsSync(join(imagesDir(), keep.id))).toBe(true)
    expect(existsSync(join(imagesDir(), drop.id))).toBe(false)
    expect(existsSync(join(imagesDir(), 'unrelated.dat'))).toBe(true)
  })

  it('finds references nested arbitrarily deep (only over-references, never mis-deletes a live image)', () => {
    const ref = saveImages([{ mediaType: 'image/png', dataBase64: b64('DEEP') }])[0]!
    gcImages({ a: { b: [{ c: [ref.id] }] }, wallpaper: 'ignored' })
    expect(existsSync(join(imagesDir(), ref.id))).toBe(true)
  })

  it('is a no-op when nothing is referenced but does clear orphans', () => {
    const orphan = saveImages([{ mediaType: 'image/png', dataBase64: b64('ORPHAN') }])[0]!
    ageFile(orphan.id)
    gcImages({})
    expect(existsSync(join(imagesDir(), orphan.id))).toBe(false)
  })

  it('宽限期内的文件哪怕暂时没被引用也不删——落图的字节和引用它的那段文字是两次分开的写,中间那一刻的快照本来就看不到引用', () => {
    const justWritten = saveImages([{ mediaType: 'image/png', dataBase64: b64('JUST_WRITTEN') }])[0]!
    gcImages({})
    expect(existsSync(join(imagesDir(), justWritten.id))).toBe(true)
  })

  // ★ 启动 GC 挪到窗口 ready-to-show 之后(2026-10-30)之后才够得着的一条:一张老孤儿被
  //   **再存一次**(内容寻址,existsSync 命中、不重写),新引用还只在调用方内存里 —— 这时跑
  //   GC,按 mtime 它仍是"老孤儿"。再存必须把它算成刚写的。
  it('老孤儿被再存一次 → 算刚写的,宽限期内不删', () => {
    const ref = saveImages([{ mediaType: 'image/png', dataBase64: b64('RESAVED') }])[0]!
    ageFile(ref.id)
    const again = saveImages([{ mediaType: 'image/png', dataBase64: b64('RESAVED') }])[0]!
    expect(again.id).toBe(ref.id)
    gcImages({}) // 新引用还没落盘:state 里一条都没有
    expect(existsSync(join(imagesDir(), ref.id))).toBe(true)
  })
})

// P10:selena-img:// 是主进程上的协议处理,一屏历史十几张几 MB 截图同步读 = UI 和 IPC 一起卡。
describe('selena-img:// 协议 —— 异步读,判据不变', () => {
  const fetchImg = async (id: string): Promise<Response> => {
    protocolHandler = null
    registerImageProtocol()
    return protocolHandler!({ url: `selena-img://i/${id}` })
  }

  it('有的图 → 200 + 原样字节 + 按扩展名定的类型', async () => {
    const ref = saveImages([{ mediaType: 'image/png', dataBase64: b64('PNGDATA') }])[0]!
    const r = await fetchImg(ref.id)
    expect(r.status).toBe(200)
    expect(r.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await r.arrayBuffer()).toString('utf8')).toBe('PNGDATA')
  })

  it('id 形状合法但文件不在 → 404(不是 500);形状不合法 → 400', async () => {
    expect((await fetchImg(`${'a'.repeat(64)}.png`)).status).toBe(404)
    expect((await fetchImg('../../etc/passwd')).status).toBe(400)
  })

  it('★ 读图不走 readFileSync(主线程同步读就是 P10 要去掉的那件事)', async () => {
    const ref = saveImages([{ mediaType: 'image/png', dataBase64: b64('ASYNC') }])[0]!
    const spy = vi.mocked(fsMod.readFileSync)
    spy.mockClear()
    expect((await fetchImg(ref.id)).status).toBe(200)
    const syncReads = spy.mock.calls.filter((c) => String(c[0]).endsWith(ref.id))
    expect(syncReads).toEqual([])
  })
})
