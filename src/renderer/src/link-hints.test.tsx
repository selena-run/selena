// @vitest-environment jsdom
//
// 链接那几条(./link-hints.tsx、./links-on-screen.ts)。
//
// 挂的是**真的** LinkLayer、真的 xterm:要钉的正是「打开」走的就是鼠标点它的那条路,不是另写了一套。

import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
for (const [k, v] of [['offsetWidth', 320], ['offsetHeight', 16]] as const)
  Object.defineProperty(HTMLElement.prototype, k, { configurable: true, get: () => v })
const off = (): void => {}
window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener: off, removeEventListener: off, addListener: off, removeListener: off })) as unknown as typeof window.matchMedia
vi.stubGlobal('SVGAElement', class {})
const openExternal = vi.fn()
const writeText = vi.fn()
;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  browser: { open: vi.fn(), openExternal, openWith: vi.fn(async () => true), apps: vi.fn(async () => []) },
  clipboard: { writeText, readText: async () => '' },
  shortcuts: { noteLocalCommand: vi.fn(), onRepeat: vi.fn(), onLeader: vi.fn() }
}

const { Terminal } = await import('@xterm/xterm')
const { attachCopyMode } = await import('./term-copy-mode')
const { LinkLayer } = await import('./link-open')
const { LinkHints, otherPage, runLinkCommand } = await import('./link-hints')
const { linksOnScreen } = await import('./links-on-screen')
const { currentMessage, resetEcho } = await import('./echo')
const { registerLocalRunner } = await import('./local-command')
type LinkTagging = Parameters<typeof LinkHints>[0]['tagging']
type LinkCommand = Parameters<typeof runLinkCommand>[0]
type OtherPage = Parameters<typeof runLinkCommand>[1]['from']

// jsdom 不排版:`data-at="左,上"` 给一格,没写的跟着祖先,都没写就是没画出来。
const boxOf = (el: Element | null): DOMRect => {
  const at = el?.closest('[data-at]')?.getAttribute('data-at')
  if (!at) return new DOMRect(0, 0, 0, 0)
  const [x, y, w = 100, h = 20] = at.split(',').map(Number)
  return new DOMRect(x, y, w, h)
}
const clicked = vi.fn()
const ask = vi.fn(async (_title: string, _label: string, _rows: readonly string[]): Promise<boolean> => true)
let root: Root
let page: HTMLElement
const terms: (() => void)[] = []
let show: (t: LinkTagging | null) => void = () => {}

function Shell(): React.ReactElement {
  const [tagging, setTagging] = useState<LinkTagging | null>(null)
  show = setTagging
  return (
    <>
      <LinkLayer onLocal={() => {}} />
      {tagging && <LinkHints key={tagging.id} tagging={tagging} onClose={() => setTagging(null)} />}
    </>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  ask.mockImplementation(async () => true)
  resetEcho()
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return boxOf(this)
  })
  vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
    return [boxOf(this)] as unknown as DOMRectList
  })
  Range.prototype.getBoundingClientRect = function (this: Range) {
    const el = this.startContainer.parentElement
    // 输入框里的字量的是它旁边那层镜像(field-hits.ts)。
    const b = boxOf(el?.closest('.field-hits') ? page.querySelector('textarea') : el)
    return new DOMRect(b.left + this.startOffset, b.top, b.width && 5, b.height)
  }
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(() => f(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
  page = document.body.appendChild(document.createElement('div'))
  root = createRoot(document.body.appendChild(document.createElement('div')))
  act(() => root.render(<Shell />))
})
afterEach(() => {
  for (const done of terms.splice(0)) done()
  act(() => root.unmount())
  delete (Range.prototype as Partial<Range>).getBoundingClientRect
  delete (document as Partial<Document>).elementFromPoint
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

function put(html: string): void {
  page.innerHTML = html
  for (const b of page.querySelectorAll('button')) b.addEventListener('click', () => clicked(b.textContent))
}
const web = (n: number, y = n * 30): string => `<a href="https://x.dev/${n}" data-at="0,${y}">第 ${n} 个</a>`
const settle = (): Promise<void> => act(async () => new Promise((r) => setTimeout(r, 15)))
async function run(cmd: LinkCommand, from: OtherPage = null): Promise<void> {
  act(() => runLinkCommand(cmd, { tag: (t) => show(t), ask, from }))
  await settle()
}
async function press(...keys: string[]): Promise<void> {
  for (const key of keys) act(() => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })))
  await settle()
}
const tags = (): string[] => [...document.querySelectorAll('.avy__tag')].map((t) => t.textContent!)
const on = (): number => document.querySelectorAll('.avy__tag--on').length
const hint = (): string => document.querySelector('.avy__hint')?.textContent ?? ''
const addresses = (): string[] => {
  const { links, close } = linksOnScreen()
  close()
  return links.map((l) => l.link.address)
}

/** 一块真终端,摆在 (0, top),一格 10×20。 */
async function terminal(text: string, top = 0): Promise<void> {
  const host = page.appendChild(document.createElement('div'))
  host.dataset.focusRegion = 'terminal'
  const term = new Terminal({ cols: 20, rows: 4, scrollback: 50 })
  term.open(host)
  host.querySelector('.xterm-screen')!.setAttribute('data-at', `0,${top},200,80`)
  const mode = attachCopyMode(term, host)
  terms.push(() => (mode.dispose(), term.dispose()))
  await new Promise<void>((r) => term.write(text.replace(/\n/g, '\r\n'), r))
}

describe('眼前有哪些链接', () => {
  it('点得动的、写在代码和输入框里的、终端里的,从上到下', async () => {
    put(`
      <div class="chat__log"><div class="chat__row" data-row="1"><p data-at="0,60">见 ${web(1, 60)} 和
        <button class="filemention" data-link="src/a.ts:12" data-at="200,60">a.ts:12</button></p></div></div>
      <textarea data-at="0,10">curl https://api.x.dev/v1</textarea>`)
    await terminal('up at localhost:5173\n', 200)
    expect(addresses()).toEqual(['https://api.x.dev/v1', 'https://x.dev/1', 'src/a.ts:12', 'http://localhost:5173'])
  })

  it('★ 没画出来的、滚出去的、被盖住的都不算', () => {
    put(`${web(1)}<a href="https://x.dev/no-box">没画</a><a href="https://x.dev/up" data-at="0,-50">滚上去了</a>${web(2)}<div id="cover"></div>`)
    document.elementFromPoint = (_x, y) => (y > 55 ? document.getElementById('cover') : page.querySelector('a'))
    expect(addresses()).toEqual(['https://x.dev/1'])
  })

  it('★ 待办备注里、md 的编辑态里也算:那儿点一下是放光标、改那一段,打开得另点一个', async () => {
    const inside = vi.fn()
    put(`<div contenteditable="true">${web(1)}</div><div data-md-edit-mode="1">${web(2)}<a href="#三" data-at="0,90">第三节</a></div>`)
    page.addEventListener('click', inside)
    expect(addresses()).toEqual(['https://x.dev/1', 'https://x.dev/2', '#三'])
    for (const { link } of linksOnScreen().links) link.open()
    expect(openExternal.mock.calls).toEqual([['https://x.dev/1'], ['https://x.dev/2']])
    expect(currentMessage()).toContain('先退出编辑')
    expect(inside).not.toHaveBeenCalled()
  })

  it('备注里光标停在链接上冒出来的那张小卡,不再算一遍', () => {
    put(`<div contenteditable="true">${web(1)}</div><div class="mdxeditor-popup-container">${web(1)}</div>`)
    expect(addresses()).toEqual(['https://x.dev/1'])
  })

  it('链接自己的字里写着网址的,只算一个', () => {
    put('<div class="chat__log"><div class="chat__row" data-row="1"><p data-at="0,60"><a href="https://x.dev/">https://x.dev/</a></p></div></div>')
    expect(addresses()).toEqual(['https://x.dev/'])
  })

  it('★ 终端里折成几排的一条网址算一个;头几排滚上去了,标签贴在露着的那一排', async () => {
    const long = `https://x.dev/${'a'.repeat(40)}`
    await terminal(`${long}\n1\n2`)
    const seen = linksOnScreen()
    // 20 格宽、4 排:网址占 3 排,第一排滚出去了。
    expect(seen.links.map((l) => l.link.address)).toEqual([long])
    expect(seen.links[0].rect()).toMatchObject({ x: 0, y: 0, width: 10, height: 20 })
    seen.close()
  })
})

describe('⌥M x O / Y:按标签挑一个', () => {
  it('★ 打开:和鼠标点它走同一条路 —— 网址归 LinkLayer,文件名归它自己那颗按钮', async () => {
    put(`${web(1)}<button class="filemention" data-link="src/a.ts" data-at="0,60">a.ts</button>`)
    await run('link-open')
    expect(tags()).toEqual(['a', 's'])
    await press('a')
    expect(openExternal.mock.calls).toEqual([['https://x.dev/1']])
    expect(tags()).toEqual([])
    await run('link-open')
    await press('s')
    expect(clicked.mock.calls).toEqual([['a.ts']])
  })

  it('复制地址:文件是带行号的那一串;没有地址的按钮不贴标签', async () => {
    put(`${web(1)}<button class="filemention" data-link="src/a.ts:12" data-at="0,60">a.ts:12</button><button class="filemention" data-at="0,90">查看方案</button>`)
    await run('link-copy')
    expect(tags()).toEqual(['a', 's'])
    await press('s')
    expect(writeText.mock.lastCall?.[0]).toBe('src/a.ts:12')
    expect(currentMessage()).toBe('已复制 src/a.ts:12')
    expect(clicked).not.toHaveBeenCalled()
  })

  it('只有一个就不贴标签,直接办', async () => {
    put(web(1))
    await run('link-open')
    expect(tags()).toEqual([])
    expect(openExternal).toHaveBeenCalledTimes(1)
  })

  it('★ 只有一个,可眼前还有够不着的:照样贴标签,点名哪块够不着,不替人开', async () => {
    put(web(1) + '<iframe data-at="0,300"></iframe>')
    await run('link-open')
    expect(tags()).toEqual(['a'])
    expect(hint()).toContain('html / pdf 预览里头的够不着')
    expect(openExternal).not.toHaveBeenCalled()
    await press('a')
    expect(openExternal).toHaveBeenCalledTimes(1)

    put(web(1))
    await run('link-copy', '助理面板')
    expect(hint()).toContain('(助理面板里头的够不着)')
    expect(writeText).not.toHaveBeenCalled()
    await press('Escape')
  })

  it('按错了一位:说一声,标签还在', async () => {
    put(web(1) + web(2))
    await run('link-open')
    await press('z')
    expect(hint()).toContain('没有这个标签')
    expect(tags()).toEqual(['a', 's'])
    expect(openExternal).not.toHaveBeenCalled()
  })

  it('一个都没有:说一句;眼前摆着网页预览的,说够不着', async () => {
    put('<p data-at="0,0">空的</p>')
    await run('link-open')
    expect(currentMessage()).toBe('眼前没有链接')
    put('<iframe data-at="0,0"></iframe>')
    await run('link-open')
    expect(currentMessage()).toContain('预览里头的够不着')
    put('')
    await run('link-open-all', '助理面板')
    expect(currentMessage()).toBe('眼前没有链接;助理面板里头的够不着,用鼠标点')
  })

  it('★ 白名单照旧:不认的协议贴得上标签也打不开,而且说得出来', async () => {
    put('<a href="javascript:alert(1)" data-at="0,0">x</a>')
    await run('link-open')
    expect(openExternal).not.toHaveBeenCalled()
    expect(currentMessage()).toContain('这种地址打不开')
  })
})

describe('⌥M x m:挑几个一起打开', () => {
  it('★ 按标签挑上,再按放下,回车按挑的先后全打开;文件不在里头', async () => {
    put(`${web(1)}${web(2)}${web(3)}<button class="filemention" data-link="a.ts" data-at="0,200">a.ts</button>`)
    await run('link-open-many')
    expect(tags()).toHaveLength(3)
    await press('d', 's', 'a', 's')
    expect(on()).toBe(2)
    expect(hint()).toContain('挑了 2 个')
    expect(openExternal).not.toHaveBeenCalled()
    await press('Enter')
    expect(openExternal.mock.calls.flat()).toEqual(['https://x.dev/3', 'https://x.dev/1'])
    expect(tags()).toEqual([])
    expect(currentMessage()).toBe('打开了 2 个网址')
  })

  it('一个都没挑就回车:说一句', async () => {
    put(web(1) + web(2))
    await run('link-open-many')
    await press('Enter')
    expect(currentMessage()).toBe('一个都没挑')
    expect(tags()).toEqual([])
  })
})

describe('⌥M x A:全打开', () => {
  it('不多的直接开,同一个地址只开一次;文件不开', async () => {
    put(`${web(1)}${web(2)}${web(1, 90)}<button class="filemention" data-link="a.ts" data-at="0,200">a.ts</button>`)
    await run('link-open-all')
    expect(ask).not.toHaveBeenCalled()
    expect(openExternal.mock.calls.flat()).toEqual(['https://x.dev/1', 'https://x.dev/2'])
    expect(clicked).not.toHaveBeenCalled()
    expect(currentMessage()).toBe('打开了 2 个网址')
  })

  it('在助理里按的:开的是主窗口里那几个,说清助理里头的没开', async () => {
    put(web(1))
    await run('link-open-all', '助理面板')
    expect(currentMessage()).toBe('打开了 1 个网址;助理面板里头的够不着')
  })

  it('★ 多于 5 个先问,列得出是哪些;不答应就一个都不开', async () => {
    put([1, 2, 3, 4, 5, 6].map((n) => web(n)).join(''))
    ask.mockImplementationOnce(async () => false)
    await run('link-open-all')
    expect(ask.mock.calls[0][0]).toBe('打开这 6 个网址')
    expect(ask.mock.calls[0][2]).toHaveLength(6)
    expect(openExternal).not.toHaveBeenCalled()
    await run('link-open-all')
    expect(openExternal).toHaveBeenCalledTimes(6)
  })

  it('只有文件:说清为什么不开', async () => {
    put('<button class="filemention" data-link="a.ts" data-at="0,0">a.ts</button>')
    await run('link-open-all')
    expect(currentMessage()).toContain('文件一次只开得了一个')
  })
})

describe('⌥M x o / y:光标处的那个', () => {
  /** 光标在 `‸` 那儿的一个输入框。 */
  const typing = (value: string): void => {
    put('<div data-focus-region="composer"><textarea></textarea></div>')
    const ta = page.querySelector('textarea')!
    ta.value = value.replace('‸', '')
    ta.focus()
    ta.setSelectionRange(value.indexOf('‸'), value.indexOf('‸'))
  }

  it('输入框里的网址:打开、复制', async () => {
    typing('看 https://x.dev/‸a。再说')
    await run('link-open-at-point')
    expect(openExternal.mock.calls).toEqual([['https://x.dev/a']])
    await run('link-copy-at-point')
    expect(writeText.mock.lastCall?.[0]).toBe('https://x.dev/a')
  })

  it('代码编辑器里的:网址认,没带行号的 `res.json` 不认', async () => {
    put('<div class="monaco-editor" id="code"><textarea></textarea></div>')
    let at = 8
    const text = 'const a = res.json() // 见 https://x.dev/doc\n'
    registerLocalRunner(page.querySelector('#code')!, { run: () => 'unknown', where: () => null, text: () => ({ text: () => text, at: () => at }) as never })
    page.querySelector('textarea')!.focus()
    at = 14
    await run('link-open-at-point')
    expect(currentMessage()).toBe('光标处没有链接')
    at = 30
    await run('link-copy-at-point')
    expect(writeText.mock.lastCall?.[0]).toBe('https://x.dev/doc')
  })

  it('终端里光标停着的那条', async () => {
    await terminal('open http://x.dev/t')
    page.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea')!.focus()
    await run('link-open-at-point')
    expect(openExternal.mock.calls).toEqual([['http://x.dev/t']])
  })

  it('★ 待办备注里:光标在链接的字上、紧挨着末尾,都是那个链接;直接写着的网址也认', async () => {
    put('<div contenteditable="true" tabindex="0"><p>看 <a href="https://x.dev/a"><span>这篇</span></a></p><p>别处 https://x.dev/b</p><p>没有</p></div>')
    page.querySelector<HTMLElement>('[contenteditable]')!.focus()
    const at = async (n: number, node: Node, offset: number): Promise<unknown> => {
      window.getSelection()!.collapse(node, offset)
      await run('link-open-at-point')
      expect(openExternal).toHaveBeenCalledTimes(n)
      return openExternal.mock.lastCall?.[0]
    }
    const [link, bare, none] = [page.querySelector('span')!, ...page.querySelectorAll('p:not(:first-child)')].map((el) => el.firstChild!)
    expect(await at(1, link, 1)).toBe('https://x.dev/a')
    expect(await at(2, link, 2)).toBe('https://x.dev/a')
    expect(await at(3, bare, 8)).toBe('https://x.dev/b')
    await at(3, none, 1)
    expect(currentMessage()).toBe('光标处没有链接')
  })

  it('没有的、没地址可复制的,各说各的', async () => {
    typing('没‸有')
    await run('link-open-at-point')
    expect(currentMessage()).toBe('光标处没有链接')
    put('<button class="toolitem__file--link">查看方案</button>')
    page.querySelector('button')!.focus()
    await run('link-copy-at-point')
    expect(currentMessage()).toBe('光标处这个按钮没有地址可复制')
  })

  it('★ 键是在网页、助理里按的:主窗口里剩着的那个光标不算数', async () => {
    typing('https://x.dev/‸a')
    for (const layer of ['preview', 'butler']) {
      await run('link-open-at-point', otherPage(layer))
      expect(currentMessage()).toBe(`${layer === 'butler' ? '助理面板' : '网页'}里头的链接够不着,用鼠标点`)
      await run('link-copy-at-point', otherPage(layer))
    }
    expect(openExternal).not.toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
    await run('link-open-at-point', otherPage('composer'))
    expect(openExternal).toHaveBeenCalledTimes(1)
  })
})
