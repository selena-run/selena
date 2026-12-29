// @vitest-environment jsdom
//
// 挂在按钮上的小菜单收起时,**焦点该不该还给那颗按钮**(B7,2026-11-07)。
//
// 背景:`AnchoredPopover`(ui-shared.tsx)2026-11-03 起「焦点去了别处也关」—— 键盘把人带去
// 草稿纸 / helm 时,浮层得收掉,不然它盖在新开的东西上面。它关的方式是调调用方的 `onClose`。
// 而「预览配色」(editor/preview-theme.tsx 的 PreviewThemeButton)和设置页的 SettingsPicker
// (settings-controls.tsx)这两颗的 `close()` 原来**无条件** `btnRef.focus()` —— 于是
// 「开着菜单按 ⌥M b s」:草稿纸拿到焦点 → focusin 触发浮层收起 → close() 把焦点拽回按钮,
// 接下来打的字一个都进不了草稿纸。不报错,表现就是"草稿纸开了,但打字没反应"。
//
// 要的行为按**收起的原因**分:
//   · 焦点已经去了外面(focus-out)       ⇒ 不回焦,留在人去的地方 —— 这条是 bug 本身;
//   · Esc / ⌃G(取消链)、选中一项         ⇒ 照旧回到按钮(键盘用户要靠它接着走);
//   · 再点一次锚点按钮                    ⇒ 焦点在按钮上(浏览器 mousedown 本来就给它);
//   · 鼠标点外面(outside-click)          ⇒ 保持现状:onClose 照旧回焦。
// 后三条在 HEAD 上就是绿的,留着是为了钉住"修的时候别一刀切把回焦整个删了"——
// 只有第一条的话,一个把 `btnRef.focus()` 整行删掉的"修复"也是全绿。
//
// ⚠️ 每条都先等过 FOCUS_SETTLE_MS(ui-shared.tsx,300ms)再动手:开浮层那一下自己带出的
//    焦点变动在那个窗口里不算"去了别处"(toolbar-probe T13 那条),不等过去的话 focus-out
//    那条根本不会触发关闭,红绿都和被测的东西无关。几条用例只差"怎么关"这一个条件。
//
// ⚠️ 菜单 portal 到 `document.body`,查它一律从 document 查,不是从 host 查。
//
// 真 Electron 那一半(⌥M b s 真开草稿纸、page.keyboard 真打字)在 e2e/popover-refocus-probe.mjs。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { resetCancelStack } from './cancel-stack'
import type { PopoverCloseReason } from './ui-shared'

// ui-shared(以及经 glyphs 引它的 preview-theme)在**模块加载那一刻**就读 window.api.platform
// (同 jump-nav.test.tsx 那段)。
vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    clipboard: { writeText: () => {} }
  }
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const { AnchoredPopover } = await import('./ui-shared')
const { PreviewThemeButton } = await import('./editor/preview-theme')
const { SettingsPicker } = await import('./settings-controls')

/** 比 FOCUS_SETTLE_MS(300)多一截 —— 见文件头第一条 ⚠️。 */
const SETTLE_MS = 380
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 查不到就当场抛、报出查的是什么 —— 比 `!` 断言后在下一行炸一个 "of null" 好认。 */
function must<T>(x: T | null | undefined, what: string): T {
  if (x == null) throw new Error(`没找到 ${what}`)
  return x
}

let host: HTMLDivElement
let root: Root
/** 浮层外面一个**可聚焦**的地方 —— 草稿纸 / helm 输入框在这份测里就是它。 */
let outside: HTMLTextAreaElement
/** 浮层外面一块**不可聚焦**的空白 —— 鼠标点外面关浮层那条用。 */
let blank: HTMLDivElement

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  outside = document.createElement('textarea')
  outside.className = 'outside-ta'
  document.body.appendChild(outside)
  blank = document.createElement('div')
  blank.className = 'outside-blank'
  document.body.appendChild(blank)
  root = createRoot(host)
  localStorage.clear()
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  outside.remove()
  blank.remove()
  resetCancelStack()
})

/** 读数时把"焦点在谁身上"说成人话,红的时候一眼看得出被拽去了哪。 */
function who(el: Element | null): string {
  if (!el || el === document.body) return 'body'
  if (el === outside) return '外面的输入框'
  const h = el as HTMLElement
  return `${h.tagName.toLowerCase()}.${String(h.className).split(' ').filter(Boolean).join('.')}`
}

/**
 * 真浏览器里鼠标点一颗按钮的顺序:mousedown(捕获阶段先到 AnchoredPopover 的点外面判据)→
 * 默认动作把焦点交给它 → click。只调 `.click()` 的话前两步都没有,测的就不是那条路了。
 */
async function mouseClick(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    el.focus()
    el.click()
  })
}

/** 四种"怎么关"。每种都在浮层已经开稳(过了 FOCUS_SETTLE_MS)之后动手。 */
const CLOSERS = {
  /** 键盘把焦点带去了外面(⌥M b s 开草稿纸那一下就是这个)。 */
  focusOut: async (): Promise<void> => {
    await act(async () => outside.focus())
  },
  /** 取消链(Esc)。从焦点所在处派发,冒泡/捕获都按真路径走到 cancel-stack 的 window 监听。 */
  esc: async (): Promise<void> => {
    await act(async () => {
      const t = document.activeElement ?? document.body
      t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
  },
  /** 鼠标点浮层外面一块不可聚焦的空白(jsdom 不会替它挪焦点 —— 读到的就是 onClose 自己干了什么)。 */
  outsideClick: async (): Promise<void> => {
    await act(async () => {
      blank.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    })
  }
}

// ── 公共壳:onClose 拿得到"为什么关" ────────────────────────────────────────────────

describe('AnchoredPopover:onClose 带上收起的原因', () => {
  /** 一个只记账、不真收起的调用方 —— 看的是壳报上来的原因,不是谁收了浮层。 */
  function Probe({ log }: { log: PopoverCloseReason[] }): React.JSX.Element {
    const [open, setOpen] = useState(false)
    const ref = useRef<HTMLButtonElement>(null)
    return (
      <>
        <button ref={ref} className="probe-btn" onClick={() => setOpen(true)}>
          x
        </button>
        {open && ref.current && (
          <AnchoredPopover anchor={ref.current} onClose={(why) => log.push(why)} className="probe-pop">
            <button className="probe-item">a</button>
          </AnchoredPopover>
        )}
      </>
    )
  }

  async function openProbe(log: PopoverCloseReason[]): Promise<void> {
    await act(async () => root.render(<Probe log={log} />))
    await mouseClick(must(host.querySelector<HTMLButtonElement>('.probe-btn'), '.probe-btn'))
    expect(document.querySelector('.probe-pop')).not.toBeNull()
    await act(async () => sleep(SETTLE_MS))
  }

  it('焦点去了外面 ⇒ focus-out', async () => {
    const log: PopoverCloseReason[] = []
    await openProbe(log)
    await CLOSERS.focusOut()
    expect(log).toEqual(['focus-out'])
  })

  it('Esc(取消链)⇒ cancel', async () => {
    const log: PopoverCloseReason[] = []
    await openProbe(log)
    await CLOSERS.esc()
    expect(log).toEqual(['cancel'])
  })

  it('鼠标点外面 ⇒ outside-click', async () => {
    const log: PopoverCloseReason[] = []
    await openProbe(log)
    await CLOSERS.outsideClick()
    expect(log).toEqual(['outside-click'])
  })

  it('窗口尺寸变了 ⇒ resize(不再把 Event 对象当参数漏给调用方)', async () => {
    const log: PopoverCloseReason[] = []
    await openProbe(log)
    await act(async () => window.dispatchEvent(new Event('resize')))
    expect(log).toEqual(['resize'])
  })

  it('焦点挪进浮层自己里面、挪回锚点按钮 ⇒ 都不算关', async () => {
    const log: PopoverCloseReason[] = []
    await openProbe(log)
    await act(async () => must(document.querySelector<HTMLButtonElement>('.probe-item'), '.probe-item').focus())
    await act(async () => must(host.querySelector<HTMLButtonElement>('.probe-btn'), '.probe-btn').focus())
    expect(log).toEqual([])
  })
})

// ── 两个会回焦的调用方 ──────────────────────────────────────────────────────────────

interface Caller {
  name: string
  mount: () => React.JSX.Element
  btn: () => HTMLButtonElement
  pop: string
  /** 菜单里随便一项(选它 = "选中一项"那条关法)。 */
  item: () => HTMLButtonElement
}

const many = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, name: `模型 ${i}` }))

const CALLERS: Caller[] = [
  {
    // 打开时把焦点放到当前那一项上 —— 焦点在**浮层里面**时被带走。
    name: 'PreviewThemeButton(预览配色)',
    mount: () => <PreviewThemeButton projectId="p1" path="a.md" kind="markdown" />,
    btn: () => must(host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]'), '预览配色按钮'),
    pop: '.prevtheme__menu',
    item: () => must([...document.querySelectorAll<HTMLButtonElement>('.prevtheme__opt')].at(-1), '.prevtheme__opt')
  },
  {
    // 选项过 10 个 ⇒ 带搜索框,打开时光标进搜索框(模型目录那一格就是这样)。
    name: 'SettingsPicker(带搜索框)',
    mount: () => <SettingsPicker buttonLabel="模型" options={many} activeId="m0" onPick={() => {}} />,
    btn: () => must(host.querySelector<HTMLButtonElement>('.picker__btn'), '.picker__btn'),
    pop: '.picker__menu--anchored',
    item: () => must([...document.querySelectorAll<HTMLButtonElement>('.picker__opt')].at(-1), '.picker__opt')
  },
  {
    // 选项少 ⇒ 没有搜索框,打开后焦点**留在按钮上**(账号格那种 ≤3 项的)—— 被带走的起点不同。
    name: 'SettingsPicker(无搜索框)',
    mount: () => (
      <SettingsPicker
        buttonLabel="账号"
        options={[
          { id: 'a', name: '账号 A' },
          { id: 'b', name: '账号 B' }
        ]}
        activeId="a"
        onPick={() => {}}
      />
    ),
    btn: () => must(host.querySelector<HTMLButtonElement>('.picker__btn'), '.picker__btn'),
    pop: '.picker__menu--anchored',
    item: () => must([...document.querySelectorAll<HTMLButtonElement>('.picker__opt')].at(-1), '.picker__opt')
  }
]

describe.each(CALLERS)('$name:收起时焦点落在哪', (c) => {
  async function openSettled(): Promise<void> {
    await act(async () => root.render(c.mount()))
    await mouseClick(c.btn())
    expect(document.querySelector(c.pop), '点按钮后菜单开着').not.toBeNull()
    await act(async () => sleep(SETTLE_MS))
    // 开稳之后菜单还在 —— 开菜单自己带出的焦点变动没有把它关掉(否则下面每条测的都是别的)。
    expect(document.querySelector(c.pop), '开稳之后菜单还开着').not.toBeNull()
  }

  it('★ 焦点被键盘带去外面 ⇒ 菜单收起,焦点**留在外面**,不被拽回按钮', async () => {
    await openSettled()
    await CLOSERS.focusOut()
    expect(document.querySelector(c.pop), '菜单收了').toBeNull()
    expect(who(document.activeElement)).toBe('外面的输入框')
  })

  it('Esc ⇒ 菜单收起,焦点回到按钮', async () => {
    await openSettled()
    await CLOSERS.esc()
    expect(document.querySelector(c.pop), '菜单收了').toBeNull()
    expect(document.activeElement, `焦点在 ${who(document.activeElement)}`).toBe(c.btn())
  })

  it('选中一项 ⇒ 菜单收起,焦点回到按钮', async () => {
    await openSettled()
    await mouseClick(c.item())
    expect(document.querySelector(c.pop), '菜单收了').toBeNull()
    expect(document.activeElement, `焦点在 ${who(document.activeElement)}`).toBe(c.btn())
  })

  it('再点一次按钮 ⇒ 菜单收起,焦点在按钮上', async () => {
    await openSettled()
    await mouseClick(c.btn())
    expect(document.querySelector(c.pop), '菜单收了').toBeNull()
    expect(document.activeElement, `焦点在 ${who(document.activeElement)}`).toBe(c.btn())
  })

  it('鼠标点外面空白 ⇒ 菜单收起,照旧回焦到按钮(现状,不改)', async () => {
    await openSettled()
    await CLOSERS.outsideClick()
    expect(document.querySelector(c.pop), '菜单收了').toBeNull()
    expect(document.activeElement, `焦点在 ${who(document.activeElement)}`).toBe(c.btn())
  })
})
