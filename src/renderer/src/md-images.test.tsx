// @vitest-environment jsdom
//
// md 预览里相对路径的图(`![](img/x.svg)`)按 md 所在目录读成 data URL —— md-images.ts,
// 接线在 MarkdownView 的 `readImage`。
//
// 钉的是几条**静默**坏法:
//  ① 解析的基准不是 md 所在目录(拼成项目根、或者漏了 `../`)⇒ 读错文件,照样裂图;
//  ② 非相对的(https / data / 绝对路径 / 走出根)也被拿去读 ⇒ 多发 IPC、或者读到项目外;
//  ③ 编辑提交后 innerHTML 被重写,src 变回相对路径,没人再换 ⇒ 改一个字图就没了;
//  ④ 就地编辑框里出现的不是源码(比如 data URL)—— 用户问的就是这条;
//  ⑤ 不传 `readImage` 的面板(方案 tab、秘书)DOM 也被动了;
//  ⑥ 远程图(https)走主进程代取(window.api.fs.fetchRemoteImage)—— 只在文件预览里,别的面板不拉。
//
// ⚠️ jsdom 不加载图片,这里只能验「src 被换成了什么」,验不了「真的画出来了」。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { FsImage } from '../../shared/fs'

vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: { open: vi.fn(), openExternal: vi.fn(), openWith: vi.fn(), apps: vi.fn(async () => []) },
    clipboard: { writeText: vi.fn() }
  }
})
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { MarkdownView } = await import('./ui-shared')

const SVG: FsImage = { dataBase64: 'PHN2Zy8+', mime: 'image/svg+xml', size: 6 }
const SVG_URL = 'data:image/svg+xml;base64,PHN2Zy8+'
/** 用户那份文档里的原句。md 放在 docs/ 下 —— 基准目录不是项目根,解析错了才看得出来。 */
const LINE = '![图 2 量一个房角](img/02-rope-reading.svg)'
const MD = `# 标题\n\n${LINE}\n\n正文。\n`

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

function mount(node: React.JSX.Element): void {
  act(() => root.render(node))
}
/** 读图那条 promise 链有好几拍 then,一个宏任务把它们全冲掉。 */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0))
  })
}
const imgs = (): HTMLImageElement[] => [...host.querySelectorAll('img')]
const img = (): HTMLImageElement => {
  const el = host.querySelector('img')
  expect(el, '正文里没有 <img>').toBeTruthy()
  return el ?? document.createElement('img')
}

describe('md 预览里的相对路径图', () => {
  it('I1 按 **md 所在目录**解析,读回来换成 data URL;原始 src 记在 data-md-src', async () => {
    const read = vi.fn(async () => SVG)
    mount(<MarkdownView className="markdown-body" path="docs/guide.md" text={MD} readImage={read} />)
    await settle()
    expect(read.mock.calls).toEqual([['docs/img/02-rope-reading.svg']])
    expect(img().getAttribute('src')).toBe(SVG_URL)
    expect(img().getAttribute('data-md-src')).toBe('img/02-rope-reading.svg')
    expect(img().getAttribute('alt')).toBe('图 2 量一个房角')
  })

  it('I2 根下的 md(目录是空串)、`../` 往上走一层,都解析对', async () => {
    const read = vi.fn(async () => SVG)
    mount(<MarkdownView className="markdown-body" path="README.md" text={LINE} readImage={read} />)
    await settle()
    expect(read.mock.calls).toEqual([['img/02-rope-reading.svg']])
    read.mockClear()
    mount(<MarkdownView className="markdown-body" path="docs/a/b.md" text="![x](../shot.png)" readImage={read} />)
    await settle()
    expect(read.mock.calls).toEqual([['docs/shot.png']])
  })

  it('I3 非相对的一律不碰:data / `/` 开头 / 走出根 / 别的 scheme(https 见 I10)', async () => {
    const read = vi.fn(async () => SVG)
    // (`selena-img:` 不在这张表里:DOMPurify 本来就把那个 scheme 的 src 剥掉,轮不到这一层。)
    const srcs = [SVG_URL, '/etc/a.png', '../../out.png', 'ftp://x.test/a.png']
    const md = srcs.map((s, i) => `![${i}](${s})`).join('\n\n')
    mount(<MarkdownView className="markdown-body" path="docs/a.md" text={md} readImage={read} />)
    await settle()
    expect(read).not.toHaveBeenCalled()
    expect(imgs().map((i) => i.getAttribute('src'))).toEqual(srcs)
    expect(imgs().every((i) => !i.hasAttribute('data-md-src'))).toBe(true)
  })

  it('I4 等的时候先摘掉 src(不先闪一张裂图),到货才挂上', async () => {
    let done: (v: FsImage) => void = () => {}
    const read = vi.fn(() => new Promise<FsImage>((r) => (done = r)))
    mount(<MarkdownView className="markdown-body" path="docs/a.md" text={LINE} readImage={read} />)
    expect(img().hasAttribute('src')).toBe(false)
    done(SVG)
    await settle()
    expect(img().getAttribute('src')).toBe(SVG_URL)
  })

  it('I5 读不到 ⇒ 还回原样的 src(浏览器画标准裂图),title 写明哪个路径读不到', async () => {
    const read = vi.fn(async () => null)
    mount(<MarkdownView className="markdown-body" path="docs/a.md" text={LINE} readImage={read} />)
    await settle()
    expect(img().getAttribute('src')).toBe('img/02-rope-reading.svg')
    expect(img().title).toBe('读不到图片:docs/img/02-rope-reading.svg')
  })

  it('I6 作者写的 title 在读成功时原样保留', async () => {
    const read = vi.fn(async () => SVG)
    mount(<MarkdownView className="markdown-body" path="a.md" text={'![x](p.svg "图注")'} readImage={read} />)
    await settle()
    expect(img().getAttribute('src')).toBe(SVG_URL)
    expect(img().title).toBe('图注')
  })

  it('I7 不传 readImage(方案 tab / 秘书那块)⇒ DOM 一个字不变', async () => {
    mount(<MarkdownView className="markdown-body" path="docs/a.md" text={LINE} />)
    await settle()
    expect(img().getAttribute('src')).toBe('img/02-rope-reading.svg')
    expect(img().hasAttribute('data-md-src')).toBe(false)
  })

  it('I8 双击图那一段 ⇒ 框里是**源码那一行**,不是 data URL', async () => {
    const read = vi.fn(async () => SVG)
    mount(<MarkdownView className="markdown-body" path="docs/a.md" text={MD} readImage={read} onEdit={vi.fn()} />)
    await settle()
    expect(img().getAttribute('src')).toBe(SVG_URL)
    act(() => {
      img().dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    const box = host.querySelector<HTMLTextAreaElement>('.mdview-edit__input')
    expect(box, '双击图片段落没开出编辑框 —— 块对齐被打坏了?').toBeTruthy()
    expect(box?.value).toBe(LINE)
  })

  it('I9 编辑别的段落提交后(innerHTML 重写)图**同步**换回 data URL,不重读', async () => {
    const read = vi.fn(async () => SVG)
    function Live(): React.JSX.Element {
      const [text, setText] = useState(MD)
      return <MarkdownView className="markdown-body" path="docs/a.md" text={text} readImage={read} onEdit={setText} />
    }
    mount(<Live />)
    await settle()
    const before = img()
    const para = [...host.querySelectorAll('p')].find((p) => p.textContent === '正文。')
    expect(para).toBeTruthy()
    act(() => {
      para?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    const box = host.querySelector<HTMLTextAreaElement>('.mdview-edit__input')
    expect(box).toBeTruthy()
    if (box) box.value = '改过的正文。'
    act(() => {
      box?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    })
    expect(host.textContent).toContain('改过的正文。')
    // 真被重写过(换了一个新的 <img>),而且不等任何异步就已经是 data URL —— 命中缓存。
    expect(img()).not.toBe(before)
    expect(img().getAttribute('src')).toBe(SVG_URL)
    expect(read).toHaveBeenCalledTimes(1)
  })

  describe('远程图(主进程代取)', () => {
    const api = (globalThis as unknown as { window: { api: { fs?: unknown } } }).window.api
    afterEach(() => {
      delete api.fs
    })

    it('I10 http/https 的图交给 fetchRemoteImage(按原 URL),到货换 data URL;相对路径照旧走 readImage', async () => {
      const fetchRemoteImage = vi.fn(async () => SVG)
      api.fs = { fetchRemoteImage }
      const read = vi.fn(async () => SVG)
      const md = '![a](https://x.test/a.svg)\n\n![b](http://x.test/b.png)\n\n![c](img/c.svg)'
      mount(<MarkdownView className="markdown-body" path="docs/a.md" text={md} readImage={read} />)
      await settle()
      expect(fetchRemoteImage.mock.calls).toEqual([['https://x.test/a.svg'], ['http://x.test/b.png']])
      expect(read.mock.calls).toEqual([['docs/img/c.svg']])
      expect(imgs().map((i) => i.getAttribute('src'))).toEqual([SVG_URL, SVG_URL, SVG_URL])
      expect(imgs()[0].getAttribute('data-md-src')).toBe('https://x.test/a.svg')
    })

    it('I11 拉不到 ⇒ 还回原 URL(CSP 挡着,画裂图),title 写明', async () => {
      api.fs = { fetchRemoteImage: vi.fn(async () => null) }
      mount(<MarkdownView className="markdown-body" path="docs/a.md" text="![a](https://x.test/a.svg)" readImage={vi.fn()} />)
      await settle()
      expect(img().getAttribute('src')).toBe('https://x.test/a.svg')
      expect(img().title).toBe('拉不到远程图片:https://x.test/a.svg')
    })

    it('★ I12 不是文件预览(没传 readImage)⇒ 远程图一张都不拉', async () => {
      const fetchRemoteImage = vi.fn(async () => SVG)
      api.fs = { fetchRemoteImage }
      mount(<MarkdownView className="markdown-body" text="![a](https://x.test/a.svg)" />)
      await settle()
      expect(fetchRemoteImage).not.toHaveBeenCalled()
      expect(img().getAttribute('src')).toBe('https://x.test/a.svg')
    })
  })
})
