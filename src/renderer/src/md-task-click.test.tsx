// @vitest-environment jsdom
//
// md 预览里点任务框改源文件 —— `MarkdownView` 的 `onEdit`(2026-09-24,「预览页可编辑」阶段 0)。
// 纯函数那半在 md-task-toggle.test.ts,这一份只管**接线**:什么时候让点、点了给出什么、
// 以及两道闸没过时是不是真的一动不动。
//
// 为什么值得存在(三条都是静默坏法):
//  ① `onEdit` 是可选参数,另外三处调用方(方案 tab、秘书那块、右侧只读预览)不传 ——
//     "不传就 DOM 一个字不变"这条规矩坏掉不会报错,只是那几块的正文里凭空多出可点的框。
//  ② 两道闸(数量 / 勾没勾)拦住的是**改到别处去**,而那是静默写坏用户的文件。闸被拆掉的
//     表现是"功能更好用了",没人会当成 bug 报上来。
//  ③ 那个 effect **故意没有依赖数组**(每次渲染后重跑)。有人"顺手"给它补一个 `[html]`
//     的话,表现是捏合缩放之后框就点不动了 —— zoom 变、html 没变,而 React 照样把
//     innerHTML 重写了一遍,把 `disabled=false` 抹掉。T5 钉的就是这一条。
//
// 照 md-zoom.test.tsx 的路子:文件级 docblock 开 jsdom,真挂载 + act(),不引 testing-library。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

// ⚠️ `vi.hoisted` 而不是 beforeEach:ui-shared 在**模块加载那一刻**就读 `window.api.platform`
// (整段理由在 md-link-click.test.tsx 那处)。
vi.hoisted(() => {
  ;(globalThis as unknown as { window: { api: unknown } }).window.api = {
    platform: 'darwin',
    browser: { open: vi.fn(), openExternal: vi.fn(), openWith: vi.fn(), apps: vi.fn(async () => []) },
    clipboard: { writeText: vi.fn() }
  }
})

/**
 * 「勾没勾」那道闸只有在**顺序错位**时才说话,而错位是造不出真实输入的(marked 的 DFS
 * 顺序和行扫描顺序在 markdown 里本来就等价)。所以这里留一个开关,把 `taskMarks` 的结果倒过来
 * —— 数量照样相等,只有对应关系错了,正好是那道闸唯一要挡的东西。默认关,其余用例走真货。
 */
const mock = vi.hoisted(() => ({ shuffle: false }))
vi.mock('./md-task-toggle', async (importOriginal) => {
  const real = await importOriginal<typeof import('./md-task-toggle')>()
  return { ...real, taskMarks: (src: string) => (mock.shuffle ? [...real.taskMarks(src)].reverse() : real.taskMarks(src)) }
})

;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { MarkdownView } = await import('./ui-shared')

/** 一勾一没勾 —— 「勾没勾」那道闸只有在两个状态不同时才有分辨力。 */
const MD = '- [ ] 一\n- [x] 二\n'
/** 方括号中间那个字符的下标(源文本里)。写死是故意的:这正是会被写进 `data-task-src` 的数。 */
const AT_FIRST = MD.indexOf('[ ]') + 1
const AT_SECOND = MD.indexOf('[x]') + 1

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  mock.shuffle = false
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

const boxes = (): HTMLInputElement[] => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]

function mount(node: React.JSX.Element): void {
  act(() => root.render(node))
}

describe('MarkdownView 的 onEdit(任务框)', () => {
  it('T1 不传 onEdit ⇒ DOM 一个字不变:框还是 marked 给的 disabled,没有 data-task-src', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} />)
    expect(boxes()).toHaveLength(2)
    expect(boxes().map((b) => b.disabled)).toEqual([true, true])
    expect(boxes().map((b) => b.dataset.taskSrc)).toEqual([undefined, undefined])
  })

  it('T2 传了 ⇒ 去掉 disabled,并把源文本里的下标打在框上', () => {
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    expect(boxes().map((b) => b.disabled)).toEqual([false, false])
    expect(boxes().map((b) => b.dataset.taskSrc)).toEqual([String(AT_FIRST), String(AT_SECOND)])
    // 打上去的下标必须真的指着方括号中间(这是"改到别处去"的最后一道防线)
    for (const b of boxes()) {
      const at = Number(b.dataset.taskSrc)
      expect(MD.slice(at - 1, at + 2)).toMatch(/^\[[ x]\]$/)
    }
  })

  it('T3 点一下 ⇒ 拿到改好的**整份**源文本,只有那一个字符不同', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    act(() => boxes()[0].click())
    expect(onEdit).toHaveBeenCalledTimes(1)
    const next = onEdit.mock.calls[0][0] as string
    expect(next).toBe('- [x] 一\n- [x] 二\n')
    // 取消也走同一条路
    act(() => boxes()[1].click())
    expect(onEdit.mock.calls[1][0]).toBe('- [ ] 一\n- [ ] 二\n')
  })

  it('T4 父组件把新文本灌回来之后,画面跟着变、而且**还能接着点**', () => {
    function Host(): React.JSX.Element {
      const [text, setText] = useState(MD)
      return <MarkdownView className="markdown-body" path="doc.md" text={text} onEdit={setText} />
    }
    mount(<Host />)
    act(() => boxes()[0].click())
    expect(boxes().map((b) => b.checked)).toEqual([true, true])
    // 重渲染把 innerHTML 整片重写了一遍(React 对 dangerouslySetInnerHTML 是无条件写)——
    // 打标那个 effect 要是没跟上,这里就是两个 disabled 的框。
    expect(boxes().map((b) => b.disabled)).toEqual([false, false])
    act(() => boxes()[0].click())
    expect(boxes().map((b) => b.checked)).toEqual([false, true])
  })

  it('T5 缩放变了(html 一个字没动)之后,框还点得动', () => {
    const onEdit = vi.fn()
    const view = (zoom: number): React.JSX.Element => (
      <MarkdownView className="markdown-body" path="doc.md" text={MD} zoom={zoom} onEdit={onEdit} />
    )
    mount(view(1))
    mount(view(1.5))
    expect(boxes().map((b) => b.disabled)).toEqual([false, false])
    act(() => boxes()[0].click())
    expect(onEdit).toHaveBeenCalledTimes(1)
  })

  it('T6 数量对不上(正文里自带一个 checkbox)⇒ 整篇保持只读', () => {
    // DOMPurify 放行内嵌的 <input type=checkbox>,于是 DOM 里有 3 个、源文本里只扫得到 2 个。
    const onEdit = vi.fn()
    const md = `${MD}\n<input type="checkbox"> 手写的\n`
    mount(<MarkdownView className="markdown-body" path="doc.md" text={md} onEdit={onEdit} />)
    expect(boxes()).toHaveLength(3)
    // 一个都没打标 = 谁都不会被写回源文件。
    expect(boxes().map((b) => b.dataset.taskSrc)).toEqual([undefined, undefined, undefined])
    // marked 自己生成的那两个仍是 disabled(点不动)。第三个是用户手写的 HTML,marked 不会给它
    // 加 disabled —— 它本来就能点,而这和本功能无关:委托那一层只认打了标的框。
    expect(boxes().slice(0, 2).map((b) => b.disabled)).toEqual([true, true])
    act(() => boxes()[2].click())
    expect(onEdit).not.toHaveBeenCalled()
  })

  it('T7 数量相等但顺序错位 ⇒ 整篇保持只读(光数数看不出来的那一种)', () => {
    mock.shuffle = true
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={vi.fn()} />)
    expect(boxes().map((b) => b.disabled)).toEqual([true, true])
    expect(boxes().map((b) => b.dataset.taskSrc)).toEqual([undefined, undefined])
  })

  it('T8 自检没过就把视觉状态还回去,一个字节都不写', () => {
    const onEdit = vi.fn()
    mount(<MarkdownView className="markdown-body" path="doc.md" text={MD} onEdit={onEdit} />)
    // 把下标改成一个不是任务框的位置(现实里对应"源文本在点击和渲染之间变了")。
    const box = boxes()[0]
    box.dataset.taskSrc = '0'
    act(() => box.click())
    expect(onEdit).not.toHaveBeenCalled()
    expect(box.checked).toBe(false) // 浏览器刚勾上的那一下被还回去了
  })
})
