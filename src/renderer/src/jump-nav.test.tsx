// @vitest-environment jsdom
//
// md 预览工具条上那两颗 ← →(jump-nav.tsx)—— 跳转环唯一的鼠标入口。
//
// 这份测试钉三件**错了都不报错**的事:
//
//  ① 环两头都空时**整组不画**。画出来就是两颗永远点不动的按钮 + 一张只有"此处"一条的
//     单子(App 的 openJumpRing 会当场说一句话就返回)—— 工具条上一颗死按钮比没有更糟。
//  ② 走到头的那一侧是 `disabled`。⌥, 那条路上"到头了"是回显区一句话,而按钮这条路上
//     没有那句话的位置 —— 只能靠画出来。
//  ②' 中间那颗「走过的位置」(2026-09-08 补):它夹在两颗箭头**之间**,而且不跟着
//     disabled —— 这一组画出来的前提就是环至少一头走得动 ⇒ 那张单子一定有东西。
//  ③ **右键挂在外面那层 span 上,不是挂在按钮上。** 真浏览器里 disabled 的按钮一个鼠标
//     事件都不派发(contextmenu 一起吞),所以挂按钮上的话"退到底了,想看看都走过哪儿"
//     恰好是打不开的那一下。jsdom 不模拟那条吞吐(手动 dispatchEvent 照样派发),所以这里
//     测的是**结构**:往那层 span 上派发,处理器得接得住 —— 谁把它挪到按钮上,事件不会
//     往下走,这条当场红。
//  ④ **左键点钟 = 贴着它的小菜单,右键 = helm 那张大单子**(2026-09-10 用户:「点击后弹出
//     一个小菜单选择吧,这样更方便,当前还要将鼠标移动到下方操作」)。这两条谁串了都不报错,
//     而串了的表现正是他抱怨的那件事:鼠标又得甩到窗口下沿。
//     ⓘ 小菜单走 portal 落在 `document.body` 上(AnchoredPopover),所以下面查它一律从
//       `document` 查,不是从 `host` 查 —— 从 host 查永远是空,会被误读成"没画出来"。
//
// 照 md-toc.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引 testing-library。

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// glyphs.tsx → ui-shared.tsx,而 ui-shared 在**模块加载那一刻**就读 window.api.platform
// (同 md-toc.test.tsx 里那段)。
vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: { open: vi.fn(), openExternal: vi.fn(), openWith: vi.fn(async () => true), apps: vi.fn(async () => []) },
    clipboard: { writeText: vi.fn() }
  }
})
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { JumpNav } = await import('./jump-nav')
const { kbRef } = await import('./ui-shared')
type JumpCandidate = import('./helm-sources').JumpCandidate

/**
 * 一份摊平好的环:三条位置,当前停在**最新**那一条(所以顺序反过来之后"此处"在最上)。
 * 形状照 App 的 `jumpLine` —— `index` 是摊平列表里的下标,**不跟着 reverse 变**。
 */
const ITEMS: JumpCandidate[] = [
  { index: 2, file: 'docs/plan.md', anchor: '目标', region: '文档', delta: 0, title: 'docs/plan.md § 目标' },
  { index: 1, file: 'src/App.tsx', line: 42, region: '文档', delta: -1, title: 'src/App.tsx 第 42 行' },
  { index: 0, region: '对话记录', delta: -2, title: '对话记录' }
]

let host: HTMLDivElement
let root: Root | undefined
const deps = { back: vi.fn(), forward: vi.fn(), list: vi.fn(), go: vi.fn() }
/** `menu()` 这一趟回什么 —— 每条测试自己摆(null = 还没走过别的位置)。 */
let snap: JumpCandidate[] | null = ITEMS

/** `history` 不给就按"有一头能走 ⇒ 环里有东西"补上(箭头只算文件,history 算整个环)。 */
function mount(ends: { back: boolean; forward: boolean; history?: boolean }): void {
  root ??= createRoot(host)
  act(() => {
    root?.render(
      <JumpNav
        ends={{ ...ends, history: ends.history ?? (ends.back || ends.forward) }}
        back={deps.back}
        forward={deps.forward}
        list={deps.list}
        menu={() => (snap ? { items: snap, go: deps.go } : null)}
      />
    )
  })
}

const buttons = (): HTMLButtonElement[] => [...host.querySelectorAll('button')]
/** 小菜单在 body 上(portal),不在 host 里 —— 见文件头 ④ 的 ⓘ。 */
const rows = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.jumpmenu__row')]

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  snap = ITEMS
  deps.back.mockClear()
  deps.forward.mockClear()
  deps.list.mockClear()
  deps.go.mockClear()
})

afterEach(() => {
  if (root) act(() => root?.unmount())
  root = undefined
  host.remove()
})

describe('JumpNav', () => {
  it('★ 两头都走不动 ⇒ 一个字都不画(没有"永远点不动的按钮")', () => {
    mount({ back: false, forward: false })
    expect(host.innerHTML).toBe('')
  })

  it('★ 两颗箭头都灰、但环里还有对话位置 ⇒ 整组照画,钟点得开(2026-12-15 箭头改成只走文件)', () => {
    mount({ back: false, forward: false, history: true })
    const [back, list, forward] = buttons()
    expect(back.disabled).toBe(true)
    expect(forward.disabled).toBe(true)
    expect(list.disabled).toBe(false)
  })

  it('★ 走到头的那一侧是 disabled', () => {
    mount({ back: true, forward: false })
    const [back, list, forward] = buttons()
    expect(back.disabled).toBe(false)
    expect(forward.disabled).toBe(true)
    // 中间那颗钟**不跟着 disabled**:它出现的时候就一定点得开(整段在 JumpNav 的头注)。
    expect(list.disabled).toBe(false)

    // 退了一格之后两边都能走 —— 那一侧的 disabled 得跟着松开
    mount({ back: true, forward: true })
    expect(buttons().every((b) => !b.disabled)).toBe(true)
  })

  it('提示里写的是此刻真按得动的那个键:改了跟着变,清掉了就不写', () => {
    const was = kbRef.current
    mount({ back: true, forward: true })
    expect(buttons()[2].title).toBe('再往前走回去(⌃⌥,)· 右键:走过的位置')
    kbRef.current = { ...was, 'jump-back': '', 'jump-forward': 'alt+/' }
    mount({ back: true, forward: true })
    expect(buttons().map((b) => b.title)).toEqual([
      '回到刚才那个位置 · 右键:走过的位置',
      expect.any(String),
      '再往前走回去(⌥/)· 右键:走过的位置'
    ])
    kbRef.current = was
  })

  it('两颗箭头点下去调的是 App 那边的 jumpStep(钟夹在它们中间)', () => {
    mount({ back: true, forward: true })
    // ⚠️ 顺序是**后退 · 钟 · 前进**:钟夹在中间(用户 2026-09-08 要的就是"这两个按钮之间"),
    //    按位置解构的这一行就是那个顺序的断言 —— 谁把它挪到两侧,这条当场红。
    const [back, , forward] = buttons()
    act(() => back.click())
    act(() => forward.click())
    expect(deps.back).toHaveBeenCalledTimes(1)
    expect(deps.forward).toHaveBeenCalledTimes(1)
    expect(deps.list).not.toHaveBeenCalled()
  })

  it('★ 右键出「走过的位置」,而处理器挂在**外面那层**上 —— 见文件头 ③', () => {
    mount({ back: true, forward: false })
    const wrap = host.querySelector('.jumpnav')
    expect(wrap).not.toBeNull()
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    act(() => void wrap?.dispatchEvent(ev))
    expect(deps.list).toHaveBeenCalledTimes(1)
    // 系统右键菜单要挡掉 —— 不挡的话我们这张单子和它叠在一起
    expect(ev.defaultPrevented).toBe(true)
  })
})

describe('JumpNav 中间那颗钟的小菜单(2026-09-10)', () => {
  /** 点钟。返回那颗按钮好接着断言 aria。 */
  function openMenu(): HTMLButtonElement {
    mount({ back: true, forward: true })
    const clock = buttons()[1]
    act(() => clock.click())
    return clock
  }

  it('★ 左键点钟 = 贴着它的小菜单,**不是** helm 那张大单子', () => {
    const clock = openMenu()
    expect(deps.list).not.toHaveBeenCalled() // 串了这一条就等于他抱怨的"还得把鼠标移到下方"
    expect(rows()).toHaveLength(3)
    expect(clock.getAttribute('aria-expanded')).toBe('true')
    // 锚点是那颗钟本身(AnchoredPopover 按它的 rect 定位)。
    expect(clock.getAttribute('aria-haspopup')).toBe('menu')
  })

  it('★ 一行上写什么和 helm 那张单子同源(文件名 / § 小节 / 第 N 行 / 差几步)', () => {
    openMenu()
    const text = rows().map((r) => r.textContent)
    // 顺序:最近的在最上 ⇒ "此处"在第一条(同浏览器长按后退那个下拉)。
    expect(text[0]).toBe('plan.md§ 目标此处')
    expect(text[1]).toBe('App.tsx第 42 行←1')
    expect(text[2]).toBe('对话记录←2')
    // 「此处」那条带 is-current(样式 + menuNavKeyDown 的落点钩子都认它)
    expect(rows()[0].className).toContain('is-current')
    expect(rows()[1].className).not.toContain('is-current')
  })

  it('★ 打开时焦点落在「往回一格」那条上 —— 落在"此处"就等于开出来按不动', () => {
    openMenu()
    expect(document.activeElement).toBe(rows()[1])
  })

  it('★ 点一行 = 跳过去(交回 App 的 jumpTake),菜单跟着收起', () => {
    openMenu()
    act(() => rows()[2].click())
    expect(deps.go).toHaveBeenCalledTimes(1)
    // 交回去的是那一条**候选本身** —— App 认的是 `index`(摊平列表里的下标,不是行号)。
    expect(deps.go.mock.calls[0][0]).toMatchObject({ index: 0, delta: -2 })
    expect(rows()).toHaveLength(0)
  })

  it('再点一下钟就收起(toggle),右键则收起小菜单、改开 helm', () => {
    const clock = openMenu()
    act(() => clock.click())
    expect(rows()).toHaveLength(0)

    act(() => clock.click())
    expect(rows()).toHaveLength(3)
    act(() => void host.querySelector('.jumpnav')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    expect(rows()).toHaveLength(0)
    expect(deps.list).toHaveBeenCalledTimes(1)
  })

  it('★ 单子摊不出两条时退回 `list` —— 那句"还没走过别的位置"只在 App 那边说一次', () => {
    snap = null
    openMenu()
    expect(rows()).toHaveLength(0)
    expect(deps.list).toHaveBeenCalledTimes(1)

    // 只有"此处"一条也一样(这一组按钮画出来的前提本该排除它,但别在这儿静默弹一张空单子)
    deps.list.mockClear()
    snap = [ITEMS[0]]
    mount({ back: true, forward: true })
    act(() => buttons()[1].click())
    expect(rows()).toHaveLength(0)
    expect(deps.list).toHaveBeenCalledTimes(1)
  })
})
