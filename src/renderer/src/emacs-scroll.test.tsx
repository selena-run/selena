// @vitest-environment jsdom
//
// 翻屏翻的是**哪一块**(./emacs-scroll.ts 的 `pick`)。
//
// 这个文件只守选容器那一步 —— 键位解析(eventSignature / kbRef)在下面被换成了假的,理由是
// 真的那份挂在 ui-shared 上,一 import 就把整棵 UI 树连同 window.api 拖进来,而它和"翻哪块"
// 一点关系都没有。
//
// 前几条用例其实是**同一个 bug 的两个方向**,漏掉任一个方向都会有人按下 ⌃V 之后翻错东西:
//   · 光标在待办清单里,却翻了背后那条对话(这就是报上来的那次);
//   · 反过来 —— 待办常驻挂载在对话之后,照 overlay 那条"最近挂载的接管"注册的话,
//     从输入框按 ⌃V 会去翻待办。
// 后一条没人报过,因为改法要是只加一行注册,它会立刻出现。
//
// 跟着 use-keymap.test.tsx 的做法:文件级 jsdom,不引 @testing-library,直接 react-dom/client。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'

vi.mock('./ui-shared', () => ({
  kbRef: { current: { 'page-down': 'ctrl+v', 'page-up': 'alt+v' } },
  eventSignature: (e: KeyboardEvent): string | null =>
    e.ctrlKey && e.key === 'v' ? 'ctrl+v' : e.altKey && e.key === 'v' ? 'alt+v' : null
}))

const { useEmacsPaging, pageScreenDir, pageBy, scrollOther, SCROLL_OTHER_EVENT } = await import('./emacs-scroll')
const { currentMessage, resetEcho } = await import('./echo')
const { useAltGlyphGuard } = await import('./alt-glyph-guard')
const { argPending, pushDigit, pushUniversal, resetPrefixArg } = await import('./prefix-arg')

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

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
  resetEcho()
  resetPrefixArg()
})

/**
 * jsdom 不排版:`clientHeight` 恒为 0,而 `scrollTop` 的 setter 在没有 layout box 时按规范
 * 直接返回 —— 赋值会被静默丢掉,四条用例会全绿成一片(读到的永远是 0 = "谁都没滚")。
 * 所以这两个属性得自己定义一份真能读写的。
 */
function makeScrollable(el: HTMLElement): void {
  let top = 0
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => (top = v) })
  Object.defineProperty(el, 'clientHeight', { get: () => 500 })
}

interface FixtureProps {
  /** 待办面板此刻是不是活的(= TasksPane 的 `active`)。 */
  tasks: boolean
  /** 再压一块 overlay 型的(helm / magit / 设置那种,不传 focusWithin)。 */
  overlay?: boolean
}

function Fixture({ tasks, overlay = false }: FixtureProps): React.JSX.Element {
  const chat = useRef<HTMLDivElement | null>(null)
  const body = useRef<HTMLDivElement | null>(null)
  const stream = useRef<HTMLDivElement | null>(null)
  const over = useRef<HTMLDivElement | null>(null)
  // 注册顺序照真实的来:对话先(App 顶层,整个会话都在),待办后。
  useEmacsPaging(chat)
  useEmacsPaging(stream, tasks, body)
  useEmacsPaging(over, overlay)
  return (
    <>
      <div data-testid="chat" ref={chat} />
      <input data-testid="composer" />
      {/* .tv-body 是焦点落点(⌥M a j 跳这儿),.tv-stream 才是有 overflow 的那个 */}
      <div data-testid="body" ref={body}>
        <div data-testid="stream" ref={stream}>
          <button data-testid="card" />
        </div>
      </div>
      <div data-testid="over" ref={over} />
    </>
  )
}

function mount(props: FixtureProps): void {
  act(() => root.render(<Fixture {...props} />))
  for (const id of ['chat', 'stream', 'over']) {
    makeScrollable(host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!)
  }
}

/** 从某个元素上按一记 ⌃V(冒泡到 window,监听就挂在那儿)。 */
function pageDown(testid: string): void {
  const el = host.querySelector<HTMLElement>(`[data-testid="${testid}"]`)!
  act(() => {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true }))
  })
}

/** 谁动了。四条用例全靠它断言 —— 「翻了谁」和「没翻谁」是同一句话的两半。 */
function scrolled(): string[] {
  return ['chat', 'stream', 'over'].filter(
    (id) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.scrollTop > 0
  )
}

describe('翻完当场通知', () => {
  // 对话靠 scroll 事件知道人离开了底;等浏览器下一帧那个,中间来一个字就又被拽回去了。
  it('翻动了 → 事件在 pageBy 返回之前就到,读到的是新位置', () => {
    mount({ tasks: false })
    const chat = host.querySelector<HTMLElement>('[data-testid="chat"]')!
    const at: number[] = []
    chat.addEventListener('scroll', () => at.push(chat.scrollTop))
    pageBy(chat, 1)
    expect(at).toEqual([chat.scrollTop])
    expect(chat.scrollTop).toBeGreaterThan(0)
  })

  it('已经到头、一格没动 → 不发', () => {
    const box = document.createElement('div')
    Object.defineProperty(box, 'scrollTop', { get: () => 0, set: () => {} })
    const heard = vi.fn()
    box.addEventListener('scroll', heard)
    pageBy(box, -1)
    expect(heard).not.toHaveBeenCalled()
  })
})

describe('翻屏选容器', () => {
  it('光标在待办清单里 → 翻清单,不动背后那条对话', () => {
    mount({ tasks: true })
    pageDown('card')
    expect(scrolled()).toEqual(['stream'])
  })

  it('光标在 .tv-body 上(刚 ⌥M a j 跳进来,还没落到某一行)→ 照样翻清单', () => {
    mount({ tasks: true })
    pageDown('body')
    expect(scrolled()).toEqual(['stream'])
  })

  it('光标在输入框里 → 翻对话,哪怕待办活着且挂得更晚', () => {
    mount({ tasks: true })
    pageDown('composer')
    expect(scrolled()).toEqual(['chat'])
  })

  it('待办藏起来时根本不在栈里 —— 它那片 DOM 上按也翻对话', () => {
    mount({ tasks: false })
    pageDown('card')
    expect(scrolled()).toEqual(['chat'])
  })

  it('overlay 照旧不看焦点:最近挂载的接管(输入框里按也翻它)', () => {
    mount({ tasks: true, overlay: true })
    pageDown('composer')
    expect(scrolled()).toEqual(['over'])
  })
})

// ── 焦点在哪块面板,就翻哪块 ───────────────────────────────────────────────────
// 上面那几条管「登记过的」;这一组管「焦点在一块**没登记**的面板里」。以前这种时候一律退回去翻
// 背后那条对话 —— 眼睛看着 md 预览 / 设置,滚走的却是对话,而且要切回去才发现。

/** 一块块真实的 `data-focus-region`。`modal` = 设置 / 通知中心那种盖住全屏的浮层。 */
function Regions({ modal = false }: { modal?: boolean }): React.JSX.Element {
  const chat = useRef<HTMLDivElement | null>(null)
  const tree = useRef<HTMLDivElement | null>(null)
  const panel = useRef<HTMLDivElement | null>(null)
  useEmacsPaging(panel, modal)
  // 常驻面板可以比浮层挂得更晚(切项目时整块重挂),所以刻意排在后面。
  useEmacsPaging(chat)
  useEmacsPaging(tree, true, tree)
  return (
    <>
      <div data-box="chat" ref={chat}>
        <div data-focus-region="chat" data-testid="log" />
      </div>
      <div data-focus-region="composer">
        <textarea data-testid="ask" />
      </div>
      <div data-focus-region="find-bar">
        <input data-testid="chat-find" />
      </div>
      <div data-focus-region="butler-chat" data-testid="butler" />
      <div data-box="tree" ref={tree}>
        <button data-testid="row" />
      </div>
      {/* md 预览:焦点在外壳(或外壳里那条查找栏)上,真正在滚的是里面那层 */}
      <div data-focus-region="doc" data-testid="md">
        <div data-focus-region="find-bar">
          <input data-testid="md-find" />
        </div>
        <div className="editor__mdview" data-box="md" />
      </div>
      <div data-focus-region="doc" data-testid="plan">
        <div className="planview__doc" data-box="plan" />
      </div>
      <div data-focus-region="doc" data-testid="notes">
        <div className="notes__body" data-box="notes" />
      </div>
      {/* html 预览:里面是一枚 iframe,这边滚不动它 */}
      <div data-focus-region="doc" data-testid="html">
        <iframe title="html" />
      </div>
      <div data-focus-region="scratch">
        <textarea data-testid="paper" />
      </div>
      {modal && (
        <div role="dialog" aria-modal="true">
          <input data-testid="set-search" />
          <div data-box="panel" ref={panel} />
        </div>
      )}
    </>
  )
}

describe('焦点所在的那块面板', () => {
  const boxes = (): HTMLElement[] => [...host.querySelectorAll<HTMLElement>('[data-box]')]
  const moved = (): string[] => boxes().filter((b) => b.scrollTop > 0).map((b) => b.dataset.box!)
  const show = (modal = false): void => {
    act(() => root.render(<Regions modal={modal} />))
    boxes().forEach(makeScrollable)
  }

  it.each([
    ['md', 'md'],
    ['md-find', 'md'],
    ['plan', 'plan'],
    ['notes', 'notes']
  ])('光标在文档区(%s)→ 翻那份文档,不动背后的对话', (at, box) => {
    show()
    pageDown(at)
    expect(moved()).toEqual([box])
  })

  it.each(['log', 'ask', 'chat-find', 'butler'])('光标在对话 / 输入框 / 它们的查找栏(%s)→ 照旧翻对话', (at) => {
    show()
    pageDown(at)
    expect(moved()).toEqual(['chat'])
  })

  it('焦点哪儿都没落(body)→ 照旧翻对话', () => {
    show()
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    expect(moved()).toEqual(['chat'])
  })

  it('光标在一块翻不了的面板(html 预览)→ 谁都不滚,底栏说一句', () => {
    show()
    pageDown('html')
    expect(moved()).toEqual([])
    expect(currentMessage()).toBe('这块面板不能用键盘翻屏')
  })

  it('上一屏(⌥V)也说一句:App 里那道 ⌥ 字形闸先把它拦下,不等于有面板接住了它', () => {
    // 挂的先后照 App:字形闸在前,对话的登记在后。
    const Guard = ({ children }: { children: React.ReactNode }): React.ReactNode => {
      const chat = useRef<HTMLDivElement | null>(null)
      useAltGlyphGuard()
      useEmacsPaging(chat)
      return children
    }
    act(() => root.render(<Guard><div data-focus-region="scratch"><button data-testid="tool" /></div></Guard>))
    act(() => {
      host
        .querySelector('[data-testid="tool"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'v', altKey: true, bubbles: true, cancelable: true }))
    })
    expect(currentMessage()).toBe('这块面板不能用键盘翻屏')
  })

  it('光标在别的面板的多行文本框(草稿纸)→ 谁都不滚,也不拦、不吭声:翻屏归文本框自己', () => {
    show()
    const e = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true, cancelable: true })
    act(() => {
      host.querySelector('[data-testid="paper"]')!.dispatchEvent(e)
    })
    expect(moved()).toEqual([])
    expect(e.defaultPrevented).toBe(false)
    expect(currentMessage()).toBe('')
  })

  it('⌃U 3 ⌃V 滚三行,不是翻三屏;用完就没了', () => {
    show()
    pushUniversal()
    pushDigit(3)
    pageDown('md')
    expect(moved()).toEqual(['md'])
    expect(boxes().find((b) => b.dataset.box === 'md')!.scrollTop).toBe(3 * 20)
    expect(argPending()).toBe(false)
  })

  it.each(['set-search', 'row', 'md', 'html', 'ask'])('盖住全屏的浮层开着时(焦点在 %s)→ 只翻浮层', (at) => {
    show(true)
    pageDown(at)
    expect(moved()).toEqual(['panel'])
  })
})

// helm 的输入框对每一记键都 e.stopPropagation(),上面这整套 window 监听永远收不到那记键
// (见 helm.tsx 的 onKey)。它改成自己直接调 pageScreenDir + pageBy —— 这两条测的就是它俩
// 单独拎出来用照样对,而不是只在 onKey 里跟 window 监听拼在一起时才对。
describe('pageScreenDir / pageBy(给不冒泡到 window 的面板自己翻用)', () => {
  it('⌃V → 下一屏,⌥V → 上一屏,别的键不翻', () => {
    const down = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true })
    const up = new KeyboardEvent('keydown', { key: 'v', altKey: true })
    const other = new KeyboardEvent('keydown', { key: 'a' })
    expect(pageScreenDir(down)).toBe(1)
    expect(pageScreenDir(up)).toBe(-1)
    expect(pageScreenDir(other)).toBe(0)
  })

  it('pageBy 翻一屏减去接缝重叠,方向翻得回去', () => {
    const el = document.createElement('div')
    makeScrollable(el)
    pageBy(el, 1)
    expect(el.scrollTop).toBe(500 - 48)
    pageBy(el, -1)
    expect(el.scrollTop).toBe(0)
  })

  it('给了行数就只滚那么多行,行高照那块面板自己的', () => {
    const el = host.appendChild(document.createElement('div'))
    makeScrollable(el)
    pageBy(el, 1, 3)
    expect(el.scrollTop).toBe(3 * 20) // 行高读不出数(normal)时的兜底
    el.style.lineHeight = '24px'
    pageBy(el, -1, 2)
    expect(el.scrollTop).toBe(3 * 20 - 2 * 24)
  })
})

// ⌃⌥V / ⌃⌥⇧V。类名和层级照真的那几块面板抄 —— 选错一层的后果是「按了没反应」,类型查不出来。
describe('滚另一侧', () => {
  /** 焦点停在 `at`(data-at)上按一下。返回谁滚了、滚了多少。 */
  const press = (at: string, toward: 1 | -1 = 1, n: number | null = null, start = 0): Record<string, number> => {
    const boxes = [...host.querySelectorAll<HTMLElement>('[data-box]')]
    for (const b of boxes) b.scrollTop = start
    const el = host.querySelector<HTMLElement>(`[data-at="${at}"]`)!
    el.focus()
    expect(document.activeElement, at).toBe(el)
    scrollOther(toward, n)
    expect(document.activeElement, '焦点不动').toBe(el)
    return Object.fromEntries(boxes.filter((b) => b.scrollTop !== start).map((b) => [b.dataset.box!, b.scrollTop - start]))
  }
  const page = (right: string | null, max = false): void => {
    host.innerHTML = `
      <div class="pane pane--chat">
        <div class="chat__body" data-box="chat"><div class="chat__log" data-focus-region="chat" data-at="log" tabindex="-1"></div></div>
        <div data-focus-region="composer"><textarea data-at="ask"></textarea></div>
      </div>
      <div data-focus-region="history" data-at="history" tabindex="-1"></div>
      <div data-focus-region="terminal"><textarea data-at="term"></textarea></div>
      <div data-focus-region="diag" data-at="diag" tabindex="-1"></div>
      <div data-focus-region="tasks" data-at="tasks" tabindex="-1"></div>
      ${right === null ? '' : `<div class="pane pane--preview${max ? ' is-max' : ''}">${right}</div>`}`
    for (const b of host.querySelectorAll<HTMLElement>('[data-box]')) {
      makeScrollable(b)
      Object.defineProperty(b, 'scrollHeight', { value: 1000 })
    }
  }
  const MD = '<div data-focus-region="doc" data-at="doc" tabindex="-1"><div class="editor__mdview" data-box="md"></div></div>'

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    // jsdom 不排版,谁都没有框;看不看得见在这儿只由 `hidden` 说了算。
    vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
      return (this.closest('[hidden]') ? [] : [{}]) as unknown as DOMRectList
    })
  })
  afterEach(() => void vi.restoreAllMocks())

  it.each(['ask', 'log', 'history'])('光标在对话这边(%s)→ 滚右侧那份文档一屏', (at) => {
    page(MD)
    expect(press(at)).toEqual({ md: 452 })
  })

  it.each(['doc', 'term', 'diag'])('光标在右侧 / 终端 / 问题面板(%s)→ 滚对话', (at) => {
    page(MD)
    expect(press(at)).toEqual({ chat: 452 })
  })

  it('右侧没开:输入框、历史栏里滚对话;已经在对话记录里就说一句', () => {
    page(null)
    expect(press('ask')).toEqual({ chat: 452 })
    expect(press('history')).toEqual({ chat: 452 })
    expect(currentMessage()).toBe('')
    expect(press('log')).toEqual({})
    expect(currentMessage()).toBe('右侧面板没开,没有另一侧可以滚')
  })

  it('往上、⌃U N 行、负数反过来', () => {
    page(MD)
    expect(press('ask', -1, null, 500)).toEqual({ md: -452 })
    expect(press('ask', 1, 3)).toEqual({ md: 60 })
    expect(press('ask', 1, -3, 500)).toEqual({ md: -60 })
    expect(press('ask', -1, -3)).toEqual({ md: 60 })
  })

  it('到头了说一句,不是按了没反应', () => {
    page(MD)
    expect(press('ask', -1)).toEqual({})
    expect(currentMessage()).toBe('另一侧已经到开头了')
    expect(press('ask', 1, null, 500)).toEqual({})
    expect(currentMessage()).toBe('另一侧已经到末尾了')
  })

  it('右侧几个标签都挂着,滚的是看得见的那个', () => {
    page(`<div hidden><div class="notes__body" data-box="notes"></div></div>${MD}`)
    expect(press('ask')).toEqual({ md: 452 })
  })

  it.each([
    ['代码', '<div class="editor__monaco" data-ask></div>'],
    ['对比', '<div class="editor__monaco editor__diff"><div class="editor__diff-host" data-ask></div></div>']
  ])('%s编辑器自己滚:派给它的正是听着的那一层', (_, right) => {
    page(right)
    const got: unknown[] = []
    host.querySelector('[data-ask]')!.addEventListener(SCROLL_OTHER_EVENT, (e) => {
      e.preventDefault()
      got.push((e as CustomEvent).detail)
    })
    expect(press('ask', 1, 4)).toEqual({})
    expect(got).toEqual([{ dir: 1, lines: 4 }])
  })

  it.each(['<div class="preview-site__host"></div>', '<div data-focus-region="doc"><iframe title="x"></iframe></div>'])(
    '网页 / PDF 滚不动:说清楚(%s)',
    (right) => {
      page(right)
      expect(press('ask')).toEqual({})
      expect(currentMessage()).toBe('右侧是网页或 PDF,键盘滚不动它')
    }
  )

  it('焦点在右侧那张原生网页里:页面上剩下的旧焦点不算,滚对话', () => {
    page('<div class="preview-site__host"></div>')
    vi.mocked(document.hasFocus).mockReturnValue(false)
    expect(press('ask')).toEqual({ chat: 452 })
  })

  it('右侧铺满了:不滚看不见的对话', () => {
    page(MD, true)
    expect(press('doc')).toEqual({})
    expect(currentMessage()).toBe('对话被盖住了,没有另一侧可以滚')
    expect(press('term')).toEqual({ md: 452 })
  })

  it('没有左右之分的面板(待办):说一句', () => {
    page(MD)
    expect(press('tasks')).toEqual({})
    expect(currentMessage()).toBe('这里没有另一侧可以滚')
  })

  it('焦点在 Git 状态页里:另一侧是它自己的另一扇窗口', () => {
    host.innerHTML = '<div class="magit" data-at="magit" tabindex="-1"></div><div class="pane--preview"></div>'
    const got: unknown[] = []
    host.querySelector('.magit')!.addEventListener(SCROLL_OTHER_EVENT, (e) => {
      e.preventDefault()
      got.push((e as CustomEvent).detail)
    })
    expect(press('magit', -1)).toEqual({})
    expect(got).toEqual([{ dir: -1, lines: null }])
  })
})
