// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JumpSite } from './emacs/jump-ring'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(window as unknown as { api: unknown }).api = { platform: 'darwin' }
const { AvyJump, collectAvyTargets, findHits } = await import('./avy-jump')
const { useLeaderImePark } = await import('./leader-ime')
const { configureIsearch } = await import('./isearch')
const { registerLocalRunner } = await import('./local-command')
const { hasMark, placeAt, pointOf, regionText, runPointCommand, runTextPointCommand } = await import('./point')

// jsdom 不排版。每个元素给一格,字的位置按「在它那段里第几个」往右排:够用来判先后、判动没动。
let rects = new Map<Element, DOMRect>()
let shift = 0
const boxOf = (el: Element | null): DOMRect => {
  for (let at = el; at; at = at.parentElement) if (rects.has(at)) return rects.get(at)!
  return new DOMRect(0, shift, 100, 20)
}

let root: Root | null = null
let sites: JumpSite[] = []

beforeEach(() => {
  rects = new Map()
  shift = 0
  sites = []
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return boxOf(this)
  })
  Range.prototype.getBoundingClientRect = function (this: Range) {
    const box = boxOf(this.startContainer.parentElement)
    return new DOMRect(box.left + this.startOffset * 10, box.top, 10, box.height)
  }
  vi.stubGlobal('requestAnimationFrame', (f: FrameRequestCallback) => setTimeout(() => f(0), 0))
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
  configureIsearch({
    siteNow: () => ({ anchor: document.activeElement?.id }) as unknown as JumpSite,
    pushSite: (s) => sites.push(s),
    replace: () => {}
  })
})
afterEach(() => {
  act(() => root?.unmount())
  root = null
  delete (Range.prototype as Partial<Range>).getBoundingClientRect
  delete (document as Partial<Document>).elementFromPoint
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const page = (html: string): void => void (document.body.innerHTML = html)
const $ = <T extends HTMLElement>(css: string): T => document.querySelector<T>(css)!
const chat = (rows: string): string => `<div class="chat__log" id="log" data-focus-region="chat" tabindex="-1">${rows}</div>`
const row = (id: number, html: string): string => `<div class="chat__row" data-row="${id}" tabindex="-1">${html}</div>`

/** 打开浮层。按 Esc 之类由 App 收的不在这儿。 */
function open(): { closed: () => boolean } {
  const host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  let closed = false
  const show = (on: boolean): void => root!.render(on ? <AvyJump onClose={() => ((closed = true), show(false))} /> : null)
  act(() => show(true))
  return { closed: () => closed }
}
/** 逐个按下去,再等它跳(跳在下一帧)。返回最后一记有没有被它收走。 */
async function type(keys: string, extra: KeyboardEventInit = {}): Promise<boolean> {
  let took = false
  for (const key of keys) {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
    act(() => void (document.activeElement ?? document.body).dispatchEvent(e))
    took = e.defaultPrevented
  }
  await act(async () => new Promise((r) => setTimeout(r, 15)))
  return took
}
const tags = (): string[] => [...document.querySelectorAll('.avy__tag')].map((t) => t.textContent!)
/** 光一个 ⌃U。 */
const U = { n: 4, given: true, bare: true } as const
const hint = (): string => $('.avy__hint').textContent!

describe('开着输入法', () => {
  let leader: (signal: object | null) => void = () => {}
  /** 输入框里放着光标、前缀键那边的监听也都在 —— 真窗口里就是这样。 */
  async function onDraft(run: (box: HTMLTextAreaElement) => Promise<void>): Promise<void> {
    page(`<textarea id="box"></textarea><textarea id="other"></textarea>${chat(row(1, '<p>今天的周报</p>'))}`)
    const off = (): (() => void) => () => undefined
    const onLeader = (cb: typeof leader): (() => void) => ((leader = cb), () => undefined)
    Object.assign(window.api, { shortcuts: { onLeader, onDescribeArm: off, onDescribeKey: off } })
    const host = document.createElement('div')
    document.body.append(host)
    const app = createRoot(host)
    const App = (): null => (useLeaderImePark(), null)
    act(() => app.render(<App />))
    const box = $<HTMLTextAreaElement>('#box')
    box.focus()
    await run(box)
    act(() => app.unmount())
  }

  it('★ 切走窗口再回来:还开着,就还摘着', () =>
    onDraft(async (box) => {
      const o = open()
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
      expect(box.readOnly).toBe(true)
      await type('`', { metaKey: true }) // 这一记把窗口切走了,松手松在别处
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
      expect(box.readOnly).toBe(true)
      await type('zb')
      expect(o.closed()).toBe(true)
      expect(box.readOnly).toBe(false)
    }))

  // 按 ⌘ 的那几记放行,那一下框得是可写的(⌘V 要粘得进去);手一松就重新摘上,赶在下一个字母前面。
  it('★ 放行一记带 ⌘ 的键:那一下框可写,松手之后又摘着', () =>
    onDraft(async (box) => {
      open()
      let writable: boolean | null = null
      box.addEventListener('keydown', () => (writable = !box.readOnly))
      await type('v', { metaKey: true })
      expect(writable).toBe(true)
      box.dispatchEvent(new KeyboardEvent('keyup', { key: 'Meta', bubbles: true }))
      expect(box.readOnly).toBe(true)
    }))

  it('★ 焦点换到另一个框(⌘2 换了标签):改摘新的那个', () =>
    onDraft(async (box) => {
      open()
      const other = $<HTMLTextAreaElement>('#other')
      other.focus()
      expect([box.readOnly, other.readOnly]).toEqual([false, true])
    }))

  it('★ 看着标签想了很久才按:照旧摘着', () =>
    onDraft(async (box) => {
      vi.useFakeTimers()
      open()
      vi.advanceTimersByTime(60_000)
      vi.useRealTimers()
      expect(box.readOnly).toBe(true)
    }))

  // 这几种后面都没有「松手」「窗口回来」那一下,还了就再没人摘。
  it('★ 开着时按了 ⌥M 又等到超时、窗口从后台回来、开之前前缀键就摘着:都照旧摘着', () =>
    onDraft(async (box) => {
      vi.useFakeTimers()
      leader({ prefix: 'alt+m', path: [], next: [] })
      const o = open()
      vi.advanceTimersByTime(60_000)
      vi.useRealTimers()
      expect(box.readOnly).toBe(true)
      leader({ prefix: 'alt+m', path: [], next: [] })
      leader(null)
      expect(box.readOnly).toBe(true)
      document.dispatchEvent(new Event('visibilitychange'))
      expect(box.readOnly).toBe(true)
      await type('zb')
      expect(o.closed()).toBe(true)
      expect(box.readOnly).toBe(false)
    }))

  // 组字中的键都归输入法,浮层不收。这时候把框设成只读,那段拼音就再也了结不了:字母、Esc 全都没人接。
  it('★ 拼音打到一半按下的:不摘输入法,等这段拼音了结了再摘,接着打两个字母照常跳', async () => {
    page(`<textarea id="box"></textarea>${chat(row(1, '<p>今天的周报</p>'))}`)
    const off = (): (() => void) => () => undefined
    Object.assign(window.api, { shortcuts: { onLeader: off, onDescribeArm: off, onDescribeKey: off } })
    const host = document.createElement('div')
    document.body.append(host)
    const app = createRoot(host)
    const App = (): null => (useLeaderImePark(), null)
    act(() => app.render(<App />))
    const box = $<HTMLTextAreaElement>('#box')
    box.focus()
    box.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    const o = open()
    expect(box.readOnly).toBe(false)
    expect(await type('z', { isComposing: true }), '还在选字,这一记归输入法').toBe(false)
    box.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    expect(box.readOnly).toBe(true)
    await type('zb')
    expect(o.closed()).toBe(true)
    expect(box.readOnly).toBe(false)
    act(() => app.unmount())
  })
})

describe('collectAvyTargets', () => {
  it('★ 整块右侧面板不算一处:它的字是里头所有东西的字,本来唯一的那个会变成两个,就得多按一记标签', () => {
    page('<section data-layer="right" tabindex="-1" aria-label="预览"><button>周报</button></section>')
    expect(collectAvyTargets().map((t) => t.text)).toEqual(['周报'])
  })
})

describe('对话里的字', () => {
  it('★ 只有一处就直接跳:光标落在那个字前面,焦点回到对话里', async () => {
    page(`<textarea id="box"></textarea>${chat(row(1, '<p>先看看</p>') + row(2, '<p>今天的周<b>报</b>写完了</p>'))}`)
    $('#box').focus()
    const o = open()
    await type('zb')
    expect(o.closed()).toBe(true)
    expect(pointOf($('#log'))).toEqual({ row: '2', offset: 3 })
    expect(document.activeElement?.id).toBe('log')
  })

  it('★ 跳之前记下离开的地方;打开看一眼又退出去的不记', async () => {
    page(`<textarea id="box"></textarea>${chat(row(1, '<p>周报</p>'))}`)
    $('#box').focus()
    open()
    await type('z')
    expect(sites).toEqual([])
    await type('b')
    expect(sites).toEqual([{ anchor: 'box' }])
  })

  it('跳走之后 ⌃U ⌃⎵ 回到出发的那个字', async () => {
    page(chat(row(1, '<p>从这里一直到周报为止</p>')))
    const log = $('#log')
    log.focus()
    placeAt(log, { row: '1', offset: 2 })
    open()
    await type('zb')
    expect(pointOf(log)).toEqual({ row: '1', offset: 6 })
    runPointCommand('set-mark', log, U)
    expect([pointOf(log), hasMark(log)]).toEqual([{ row: '1', offset: 2 }, false])
  })

  it('★ 放着 mark 时跳过去就是扩选', async () => {
    page(chat(row(1, '<p>从这里一直到周报为止</p>')))
    const log = $('#log')
    log.focus()
    placeAt(log, { row: '1', offset: 1 })
    runPointCommand('set-mark', log)
    open()
    await type('zb')
    expect(hasMark(log)).toBe(true)
    expect(regionText(log)).toBe('这里一直到')
  })

  it('换了一块就不算挨着:上一段的末尾和下一段的开头不是相邻的两个字', () => {
    page(chat(row(1, '<p>这一周</p><p>报告</p>')))
    expect(findHits('zb').hits).toHaveLength(0)
  })

  it('不让选的字(行号、时间)不收', () => {
    page(chat(row(1, '<p>正文</p><span style="user-select:none">周报</span>')))
    expect(findHits('zb').hits).toHaveLength(0)
  })

  it('滚出去的那几格不收', () => {
    page(chat(row(1, '<p>周报</p>') + row(2, '<p>周报</p>')))
    rects.set($('[data-row="1"]'), new DOMRect(0, -500, 100, 20))
    expect(findHits('zb').hits).toHaveLength(1)
  })

  it('★ 被盖住的不收:那一点上最上面的不是它', () => {
    page(`${chat(row(1, '<p id="a">周报</p>') + row(2, '<p id="b">周报</p>'))}<div id="menu"></div>`)
    rects.set($('#b'), new DOMRect(0, 40, 100, 20))
    document.elementFromPoint = (_x, y) => (y > 30 ? $('#b') : $('#menu'))
    const { hits } = findHits('zb')
    expect(hits.map((h) => h.owner())).toEqual([$('#b')])
  })

  it('★ 被盖住的按钮也不收:铺满的草稿纸后面那颗看不见', () => {
    page('<button id="a">周报</button><button id="b">周报</button><div id="pad"></div>')
    rects.set($('#b'), new DOMRect(0, 40, 100, 20))
    document.elementFromPoint = (_x, y) => (y > 30 ? $('#b') : $('#pad'))
    expect(findHits('zb').hits.map((h) => h.owner())).toEqual([$('#b')])
  })

  it('按钮只被压住一角的照收,滚得只剩一截的看露出来的那截', () => {
    page('<button id="a">周报</button><i id="badge"></i>')
    rects.set($('#a'), new DOMRect(0, -30, 100, 40))
    document.elementFromPoint = (x, y) => (y < 0 ? null : x < 80 ? $('#badge') : $('#a'))
    expect(findHits('zb').hits).toHaveLength(1)
  })

  it('高的一块大半截滚在外头:露出来的够半行就照收,不够的不收', () => {
    page('<button id="a">周报</button><div id="head"></div>')
    rects.set($('#a'), new DOMRect(0, 0, 100, 200))
    let shown = 160
    document.elementFromPoint = (_x, y) => (y > shown ? $('#a') : $('#head'))
    expect(findHits('zb').hits).toHaveLength(1)
    shown = 195
    expect(findHits('zb').hits).toHaveLength(0)
  })

  it('透明的勾选框:点得到的是同一个 label 里画的那格,照收', () => {
    page('<label><input id="a" type="checkbox" aria-label="周报"><span id="box"></span></label>')
    document.elementFromPoint = () => $('#box')
    expect(findHits('zb').hits).toHaveLength(1)
  })

  it('★ 落在链接里:光标在那个字上,焦点给链接,回车就能打开;链接自己不再另算一处', async () => {
    page(chat(row(1, '<p>见 <a id="a" href="https://x.test" title="周报">周报</a></p>')))
    open()
    await type('zb')
    expect(document.activeElement?.id).toBe('a')
    expect(pointOf($('#log'))).toEqual({ row: '1', offset: 2 })
  })

  it('纯图标的按钮照样按 aria-label 跳', async () => {
    page(chat(row(1, '<p>正文</p><button id="c" aria-label="复制"><svg></svg></button>')))
    open()
    await type('fz')
    expect(document.activeElement?.id).toBe('c')
  })
})

describe('文档预览', () => {
  const doc = (html: string): string => `<div id="doc" data-focus-region="doc" tabindex="-1"><div data-find-doc="">${html}</div></div>`

  it('★ 浏览器的选区收到那个字前面(⌥. 从这儿找),焦点给整块', async () => {
    page(doc('<p id="p">这一份周报</p>'))
    open()
    await type('zb')
    const sel = window.getSelection()!
    expect([sel.anchorNode, sel.anchorOffset, sel.isCollapsed]).toEqual([$('#p').firstChild, 3, true])
    expect(document.activeElement?.id).toBe('doc')
  })

  it('正选着一段字:选区拉过去', async () => {
    page(doc('<p id="p">这一份周报</p>'))
    window.getSelection()!.setBaseAndExtent($('#p').firstChild!, 0, $('#p').firstChild!, 1)
    open()
    await type('zb')
    expect(window.getSelection()!.toString()).toBe('这一份')
  })
})

describe('输入框和草稿纸', () => {
  it('★ 按字找得到,光标落过去;放着 mark 就是扩选;量位置的那层镜像用完就收', async () => {
    page('<div><textarea id="t"></textarea></div>')
    const el = $<HTMLTextAreaElement>('#t')
    el.value = '先写周报,再开会'
    el.focus()
    el.setSelectionRange(1, 1)
    runTextPointCommand('set-mark', el)
    open()
    await type('zk')
    expect([el.selectionStart, el.selectionEnd]).toEqual([1, 5])
    expect(document.querySelector('.field-hits')).toBeNull()
  })

  it('没在选就跳:⌃U ⌃⎵ 回得来', async () => {
    page('<div><textarea id="t"></textarea></div>')
    const el = $<HTMLTextAreaElement>('#t')
    el.value = '先写周报,再开会'
    el.focus()
    el.setSelectionRange(1, 1)
    open()
    await type('zk')
    expect([el.selectionStart, el.selectionEnd]).toEqual([5, 5])
    runTextPointCommand('set-mark', el, U)
    expect([el.selectionStart, el.selectionEnd]).toEqual([1, 1])
  })

  it('★ 开着的时候输入法够不着输入框,退出就还回去', () => {
    page('<textarea id="t"></textarea>')
    const el = $<HTMLTextAreaElement>('#t')
    el.focus()
    open()
    expect(el.readOnly).toBe(true)
    act(() => root!.unmount())
    root = null
    expect(el.readOnly).toBe(false)
  })

  it('组字中的键不抢', async () => {
    page('<textarea id="t"></textarea>')
    open()
    expect(await type('z', { isComposing: true })).toBe(false)
    expect(await type('z', { keyCode: 229 } as KeyboardEventInit)).toBe(false)
    expect(hint()).toContain('打两个字符')
  })
})

describe('贴标签', () => {
  it('★ 正文排在界面元素前面拿短标签;光标所在的那块又排在别的正文前面', async () => {
    page(`<button id="btn">周报</button>${chat(row(1, '<p>周报</p>'))}<textarea id="t"></textarea>`)
    const el = $<HTMLTextAreaElement>('#t')
    el.value = '周报'
    el.focus()
    const go = findHits('zb').hits.map((h) => (h.go(), document.activeElement!.id))
    expect(go).toEqual(['t', 'log', 'btn'])
  })

  it('★ 标签跟着它的字滚,编号不变', async () => {
    page(chat(row(1, '<p>周报</p>') + row(2, '<p>周报</p>')))
    open()
    await type('zb')
    expect(tags()).toEqual(['a', 's'])
    shift = 60
    await act(async () => new Promise((r) => setTimeout(r, 20)))
    expect(tags()).toEqual(['a', 's'])
    expect($('.avy__tag').style.top).toBe('60px')
    await type('s')
    expect(pointOf($('#log'))).toEqual({ row: '2', offset: 0 })
  })

  it('★ 贴着标签的工夫那段字变短、换掉了:标签收掉,按它说没有,不会关了浮层却哪儿也没去', async () => {
    page(chat(row(1, '<p id="a">见周报</p>') + row(2, '<p id="b">周报</p>') + row(3, '<p>周报</p>')))
    open()
    await type('zb')
    expect(tags()).toEqual(['a', 's', 'd'])
    ;($('#a').firstChild as Text).data = '见'
    $('#b').innerHTML = '周报'
    await act(async () => new Promise((r) => setTimeout(r, 20)))
    expect(tags()).toEqual(['d'])
    await type('a')
    await type('s')
    expect(hint()).toContain('没有这个标签')
    expect(sites).toEqual([])
    await type('d')
    expect(pointOf($('#log'))).toEqual({ row: '3', offset: 0 })
  })

  it('第一个字符报还剩几处,打错标签说一声,没有命中也说一声', async () => {
    page(chat(row(1, '<p>周报,周会</p>') + row(2, '<p>周报</p>')))
    open()
    await type('z')
    expect(hint()).toContain('还有 3 处够得着')
    await type('q')
    expect(hint()).toContain('没找到')
    await type('zb')
    await type('k')
    expect(hint()).toContain('没有这个标签')
  })

  it('★ 代码编辑器那样登记过的也算,藏着的不算', () => {
    page('<div id="on"></div><div id="off"></div>')
    rects.set($('#off'), new DOMRect(0, 0, 0, 0))
    const screen = (id: string) => () => [
      { text: '周报', rect: () => new DOMRect(0, 0, 9, 9), owner: () => $(id), go: () => {} }
    ]
    const offs = ['#on', '#off'].map((id) => registerLocalRunner($(id), { run: () => 'unknown', screen: screen(id) }))
    expect(findHits('zb').hits.map((h) => h.owner()!.id)).toEqual(['on'])
    offs.forEach((off) => off())
  })
})
