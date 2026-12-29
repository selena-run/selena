// @vitest-environment jsdom
//
// ⌥. 在代码编辑器外面:光标停在什么上就打开什么。
//
// 链接那几条挂的是**真的** LinkLayer —— 「外部链接怎么开」只有那一份规则,这里要钉的是
// ⌥. 走的确实是它,不是自己另写了一套。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LinkLayer } from './link-open'
import { setFileMentionOpener } from './file-mentions'
import { currentMessage, resetEcho } from './echo'
import { openAtPoint, openRefOnLine, refOnLine } from './open-at-point'
import { setPoint } from './point'

const { openExternal, opened, onLocal, clicked } = vi.hoisted(() => {
  const fns = { openExternal: vi.fn(), opened: vi.fn(), onLocal: vi.fn(), clicked: vi.fn() }
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: { open: vi.fn(), openExternal: fns.openExternal, openWith: vi.fn(async () => true), apps: vi.fn(async () => []) },
    clipboard: { writeText: vi.fn() }
  }
  return fns
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
// jsdom 没有这个类,而 LinkLayer 对每一记点击都要问一次「是不是图里的链接」。
vi.stubGlobal('SVGAElement', class {})

let host: HTMLDivElement
let root: Root

/** 把 `html` 里的 `‸` 拿掉,回它所在的节点和偏移 —— 光标在哪儿,看用例就看得见。 */
function plant(box: Element): { node: Text; offset: number } {
  const w = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    const i = n.data.indexOf('‸')
    if (i < 0) continue
    n.data = n.data.replace('‸', '')
    return { node: n, offset: i }
  }
  throw new Error('用例里没写光标 ‸')
}

function box(html: string, region: string, className = ''): HTMLElement {
  host.innerHTML = `<div class="${className}" data-focus-region="${region}" tabindex="-1">${html}</div>`
  const el = host.firstElementChild as HTMLElement
  for (const b of el.querySelectorAll('button')) b.addEventListener('click', () => clicked(b.textContent))
  el.focus()
  return el
}

/** 对话记录:一格一行,光标(point)放在 `‸` 那儿。 */
function chat(...rows: string[]): void {
  const el = box(rows.map((r, i) => `<div class="chat__row" data-row="r${i}">${r}</div>`).join(''), 'chat', 'chat__log')
  const at = plant(el)
  const row = at.node.parentElement!.closest('[data-row]')!
  const before = document.createRange()
  before.selectNodeContents(row)
  before.setEnd(at.node, at.offset)
  setPoint(el, { row: row.getAttribute('data-row')!, offset: before.toString().length })
}

/** 文档预览:光标就是浏览器的选区。 */
function doc(html: string): void {
  const at = plant(box(html, 'doc'))
  window.getSelection()!.collapse(at.node, at.offset)
}

/** 输入框。 */
function text(value: string): void {
  host.innerHTML = '<div data-focus-region="composer"><textarea></textarea></div>'
  const ta = host.querySelector('textarea')!
  ta.value = value.replace('‸', '')
  ta.focus()
  ta.setSelectionRange(value.indexOf('‸'), value.indexOf('‸'))
}

beforeEach(() => {
  vi.clearAllMocks()
  resetEcho()
  setFileMentionOpener((path, line, endLine, lines) => opened(path, line, endLine, lines))
  host = document.createElement('div')
  document.body.append(host)
  const layer = document.createElement('div')
  document.body.append(layer)
  act(() => {
    root = createRoot(layer)
    root.render(<LinkLayer onLocal={onLocal} />)
  })
})

afterEach(() => {
  act(() => root.unmount())
  setFileMentionOpener(null)
  document.body.innerHTML = ''
})

const NOTHING = '光标处没有能打开的东西'

describe('对话记录里', () => {
  it('光标在文件名上 ⇒ 点那颗按钮', () => {
    chat('<p>改了 <button class="filemention">src/‸a.ts:12</button> 这一处</p>')
    expect(openAtPoint()).toBe(true)
    expect(clicked).toHaveBeenCalledWith('src/a.ts:12')
    expect(opened).not.toHaveBeenCalled() // 按钮自己会开;这里再开一次就是开两遍
  })

  it('光标压在文件名第一个字上、或刚好停在末尾,都算在它上面', () => {
    chat('<p>改了 ‸<button class="filemention">src/a.ts</button> 这一处</p>')
    openAtPoint()
    expect(clicked).toHaveBeenCalledTimes(1)
    chat('<p>改了 <button class="filemention">src/a.ts</button>‸ 这一处</p>')
    openAtPoint()
    expect(clicked).toHaveBeenCalledTimes(2)
  })

  it('上一段的末尾不算压在下一段的链接上', () => {
    chat('<p>看这个‸</p><p><a href="https://selena.dev/x">文档</a></p>')
    openAtPoint()
    expect(openExternal).not.toHaveBeenCalled()
    expect(currentMessage()).toBe(NOTHING)
  })

  it('光标在外部链接上 ⇒ 按「外部链接怎么开」那份规则(默认系统浏览器)', () => {
    chat('<p>见 <a href="https://selena.dev/x">文‸档</a></p>')
    openAtPoint()
    expect(openExternal).toHaveBeenCalledWith('https://selena.dev/x')
  })

  it('本机地址进右侧预览 —— 同一份规则的另一支', () => {
    chat('<p>见 <a href="http://localhost:5173/">页‸面</a></p>')
    openAtPoint()
    expect(onLocal).toHaveBeenCalledWith('http://localhost:5173/')
  })

  it('⚠️ 链接在同一行但光标不在上面 ⇒ 不许弹浏览器', () => {
    chat('<p>‸见 <a href="https://selena.dev/x">文档</a></p>')
    openAtPoint()
    expect(openExternal).not.toHaveBeenCalled()
    expect(currentMessage()).toBe(NOTHING)
  })

  it('不在上面 ⇒ 开同一行里最近的「路径:行号」;带行号的才算', () => {
    chat('<p>‸先看 res.json 再看 src/a.ts:12 和 src/b.ts:3-9</p>')
    openAtPoint()
    expect(opened).toHaveBeenCalledWith('src/a.ts', 12, undefined, undefined)
  })

  it('最近的那个本来就是能点的文件名 ⇒ 点它,不照字面再找一遍', () => {
    chat('<p>‸见<button class="filemention">a.ts:12</button>那儿</p>')
    openAtPoint()
    expect(clicked).toHaveBeenCalledWith('a.ts:12')
    expect(opened).not.toHaveBeenCalled()
  })

  it('「同一行」不跨段,代码块里按换行切,表格是一整行', () => {
    chat('<p>这一段没有‸</p><p>src/a.ts:12</p>')
    openAtPoint()
    expect(opened).not.toHaveBeenCalled()

    chat('<pre><code>first‸ line\nsrc/a.ts:12: error</code></pre>')
    openAtPoint()
    expect(opened).not.toHaveBeenCalled()

    chat('<pre><code>src/a.ts:12: err‸or\nsrc/b.ts:3: error</code></pre>')
    openAtPoint()
    expect(opened).toHaveBeenLastCalledWith('src/a.ts', 12, undefined, undefined)

    chat('<table><tbody><tr><td>跳‸转</td><td>src/c.ts:7</td></tr></tbody></table>')
    openAtPoint()
    expect(opened).toHaveBeenLastCalledWith('src/c.ts', 7, undefined, undefined)
  })

  it('焦点自己停在一个文件名上(Tab 过去的)⇒ 开它,不看光标', () => {
    chat('<p>正‸文 <button class="filemention">a.ts</button> <button class="filemention">b.ts</button></p>')
    host.querySelectorAll('button')[1].focus()
    openAtPoint()
    expect(clicked).toHaveBeenCalledTimes(1)
    expect(clicked).toHaveBeenCalledWith('b.ts')
  })
})

describe('文档预览里', () => {
  it('光标(选区)在链接上 ⇒ 点它', () => {
    doc('<p>见 <a href="https://selena.dev/x">文‸档</a></p>')
    openAtPoint()
    expect(openExternal).toHaveBeenCalledWith('https://selena.dev/x')
  })

  it('选区不在这份文档里 ⇒ 说一句,别拿别处的选区来开', () => {
    doc('<p>‸x</p>')
    const other = document.createElement('p')
    other.innerHTML = '<a href="https://selena.dev/x">别处</a>'
    document.body.append(other)
    window.getSelection()!.collapse(other.querySelector('a')!.firstChild, 1)
    openAtPoint()
    expect(openExternal).not.toHaveBeenCalled()
    expect(currentMessage()).toBe(NOTHING)
  })
})

describe('输入框里', () => {
  it('光标在文件名上:带不带行号、带不带 @ 都认', () => {
    text('看一下 @src/‸a.ts 这个')
    openAtPoint()
    expect(opened).toHaveBeenLastCalledWith('src/a.ts', undefined, undefined, undefined)
    text('见src/a.ts:1‸2。')
    openAtPoint()
    expect(opened).toHaveBeenLastCalledWith('src/a.ts', 12, undefined, undefined)
  })

  it('光标在网址上 ⇒ 走链接那份规则;同一行里没压着的网址不开', () => {
    text('打开 https://selena.dev/x?a=1,2‸。')
    openAtPoint()
    expect(openExternal).toHaveBeenCalledWith('https://selena.dev/x?a=1,2')
    expect(document.querySelector('body > a')).toBeNull() // 借来点的那个链接要收走
    openExternal.mockClear()
    text('‸打开 https://selena.dev/x')
    openAtPoint()
    expect(openExternal).not.toHaveBeenCalled()
    expect(currentMessage()).toBe(NOTHING)
  })

  it('只看光标那一行', () => {
    text('第一行‸\nsrc/a.ts:12')
    openAtPoint()
    expect(opened).not.toHaveBeenCalled()
    expect(currentMessage()).toBe(NOTHING)
  })
})

describe('这几块之外 ⇒ 不接,也不出声(归「跳到定义」)', () => {
  it.each([
    ['代码编辑器', '<div class="monaco-editor"><textarea></textarea></div>'],
    ['终端', '<div class="xterm"><textarea></textarea></div>'],
    ['文件树', '<div data-focus-region="filetree"><div tabindex="-1"></div></div>']
  ])('%s', (_name, html) => {
    host.innerHTML = html
    host.querySelector<HTMLElement>('textarea, [tabindex]')!.focus()
    expect(openAtPoint()).toBe(false)
    expect(currentMessage()).toBe('')
  })

  it('焦点哪儿都不在', () => {
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(openAtPoint()).toBe(false)
  })
})

describe('refOnLine', () => {
  const file = (line: string, at: number, only = false): string | null => {
    const h = refOnLine(line, at, only)
    if (!h) return null
    return 'href' in h ? h.href : `${h.file.path}:${h.file.line ?? h.file.lines?.join(',') ?? ''}`
  }

  it('网址里的「…/a.ts:12」不是项目里的文件', () => {
    expect(file('https://x.dev/src/a.ts:12 出错', 40)).toBeNull()
  })
  it('localhost:端口 是地址,不是「路径:行号」', () => {
    expect(file('起在 localhost:5173 了', 6)).toBe('http://localhost:5173')
    expect(file('起在 localhost:5173 了', 0)).toBeNull()
  })
  it('一串不连续的行号照收', () => {
    expect(file('a.ts:3,7 有错', 12)).toBe('a.ts:3,7')
  })
  it('离得一样近取前一个;光标压着的永远优先', () => {
    expect(file('a.ts:1 b.ts:2', 8)).toBe('b.ts:2')
    expect(file('a.ts:1   b.ts:2', 7)).toBe('a.ts:1')
  })
  it('代码编辑器那一档:没有行号的名字、网址都不认 —— `res.json` 是代码', () => {
    expect(file('const r = await res.json()', 18, true)).toBeNull()
    expect(file('// 见 https://x.dev', 8, true)).toBeNull()
    expect(file('// 见 App.tsx:12', 0, true)).toBe('App.tsx:12')
  })
})

it('openRefOnLine:开了回 true;没有就回 false,不替上家说话', () => {
  expect(openRefOnLine('// 见 App.tsx:12', 3)).toBe(true)
  expect(opened).toHaveBeenCalledWith('App.tsx', 12, undefined, undefined)
  expect(openRefOnLine('const a = 1', 3)).toBe(false)
  expect(currentMessage()).toBe('')
})
