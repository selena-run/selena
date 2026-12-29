// @vitest-environment jsdom
//
// **md 就地改块收框之后,焦点不许丢在 body 上。**
//
// 同一个洞的第三处 —— 前两处是会话列表(history-inline-focus.test.tsx)和文件树
// (editor/tree-inline-focus.test.tsx)。形状在这儿又换了一副:前两处丢的是"某一行",
// 这儿底下那一块**根本不可聚焦**(正文是 `dangerouslySetInnerHTML` 直出的),所以落点是
// 外面那个 `[data-focus-region]` 锚点。
//
// 掉到 body 的后果(两条同时断):
//   · 层栈顺着 `activeElement.closest('[data-focus-region]')` 算 ⇒ 塌成 `['global']`
//     ⇒ `findScopeFor`(shared/store.ts)走默认分支 ⇒ **在 md 预览里按 ⌘F,查找栏弹在
//     会话面板上**;
//   · 面板级键位挂在祖先的冒泡 handler 上 ⇒ 一记都收不到。
// 两样都**不报错**,所以非得有这一份把它钉住。
//
// ⚠️ 几何一条都别在这儿验(jsdom 不做布局)—— 同 md-block-edit.test.tsx 文件头那条。
// ⚠️ 「点正文别处 ⇒ onBlur ⇒ 提交」这条路在 jsdom 里只能用"手动把焦点挪到别的实体元素上"
//    来造:真浏览器的 mousedown 会自己把焦点送到最近的可聚焦祖先,jsdom 不模拟那一步。
//    造出来的那一下验的正是闸的反面(焦点已经是别人的就别抢),见最后一条。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'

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

const MD = ['# 标题', '', '第一段。', '', '第二段。', '', '| a | b |', '| --- | --- |', '| 1 | 2 |', ''].join('\n')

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

/**
 * 真机上那一层:`.editor__doc[data-focus-region="doc"][tabindex=-1]`,里面套一份可编辑的
 * MarkdownView(editor/index.tsx 的 md 预览分支)。外面再放一个输入框当"别处"。
 */
function Harness(): React.JSX.Element {
  const [text, setText] = useState(MD)
  return (
    <>
      <div className="editor__doc" data-focus-region="doc" tabIndex={-1}>
        <MarkdownView className="editor__mdview" text={text} onEdit={setText} path="x.md" />
      </div>
      <input className="outside" />
    </>
  )
}

const doc = (): HTMLElement => host.querySelector<HTMLElement>('[data-focus-region="doc"]')!
const input = (): HTMLTextAreaElement | null => host.querySelector<HTMLTextAreaElement>('.mdview-edit__input')
const mustInput = (): HTMLTextAreaElement => {
  const el = input()
  expect(el, '该开出编辑框').toBeTruthy()
  return el!
}
const ops = (): HTMLButtonElement[] => [...host.querySelectorAll<HTMLButtonElement>('.mdview-edit__op')]
const opBy = (title: string): HTMLButtonElement => {
  const b = ops().find((x) => x.title === title)
  expect(b, `操作条上该有「${title}」`).toBeTruthy()
  return b!
}

/** 开框:真机的 mousedown 会先把焦点送到最近的可聚焦祖先,jsdom 不模拟,这里补上那一步。 */
function open(sel: string): void {
  act(() => root.render(<Harness />))
  act(() => doc().focus())
  const el = host.querySelector(sel)
  expect(el, `正文里该有 ${sel}`).toBeTruthy()
  act(() => el!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
  expect(document.activeElement, '框一开,焦点该在它里面').toBe(mustInput())
}

/** ★ 这一句就是病灶本身 —— 掉在 body 上的话 ⌘F 会跑到会话面板上去开。 */
function expectBackInDoc(): void {
  expect(document.activeElement, '焦点不许掉在 body 上').not.toBe(document.body)
  expect(document.activeElement, '该还给那个 data-focus-region 锚点').toBe(doc())
}

describe('md 就地改块 · 收框之后的焦点', () => {
  it('★ Esc 取消:焦点还给外面那个 doc 锚点', () => {
    open('.editor__mdview p')
    act(() => mustInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(input(), '框该收了').toBe(null)
    expectBackInDoc()
  })

  it('★ 改一格 → 光秃秃 ↩ 提交:同样要还回去(逐格改是要连着按的)', () => {
    open('.editor__mdview td')
    act(() => {
      const el = mustInput()
      el.value = '9'
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(input(), '框该收了').toBe(null)
    expectBackInDoc()
  })

  it('★ 整块 ⌘↩ 提交:同样要还回去', () => {
    open('.editor__mdview p')
    act(() => {
      const el = mustInput()
      el.value = '改过的一段。'
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true }))
    })
    expect(input(), '框该收了').toBe(null)
    expectBackInDoc()
  })

  it.each(['上移一格', '下移一格'])('★ 点操作条上的「%s」之后焦点不许没', (title) => {
    // 第二段 —— 上移下移都走得动,不会落到"已经是第一块了"那条早退分支上。
    act(() => root.render(<Harness />))
    act(() => doc().focus())
    const ps = [...host.querySelectorAll('.editor__mdview p')]
    act(() => ps[1].dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    expect(document.activeElement).toBe(mustInput())
    act(() => opBy(title).dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(input(), '框该收了(块挪了位置,几何是量死的)').toBe(null)
    expectBackInDoc()
  })

  it('★ 点「删除」之后焦点不许跟着那一块一起没', () => {
    open('.editor__mdview p')
    const del = ops().find((b) => b.className.includes('--danger'))
    expect(del, '操作条上该有删除').toBeTruthy()
    act(() => del!.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    expect(input()).toBe(null)
    expectBackInDoc()
  })

  it('「插一段」那两条本来就不该掉 —— 而且**不许被还焦点那一步抢走**', () => {
    open('.editor__mdview p')
    act(() => opBy('在上面插一段').dispatchEvent(new MouseEvent('click', { bubbles: true })))
    // 这条走 pendingRef 把框重开在新插的那一块上,新框的 autoFocus 自己把焦点接走了。
    // 还焦点那一步要是没带 focusHomeless() 闸,这儿就会把人的光标从新框里拽到 doc 上。
    expect(input(), '框该被重开在新插的那一块上').toBeTruthy()
    expect(document.activeElement, '焦点该在新框里,不许被拽走').toBe(input())
  })

  it('焦点已经落在别的实体元素上就别抢(点到正文外面那条路)', () => {
    open('.editor__mdview p')
    const outside = host.querySelector<HTMLInputElement>('.outside')!
    // 把焦点挪到外面 = textarea 失焦 ⇒ onBlur ⇒ commit() 收框。真浏览器里"点别处"就是这样。
    act(() => outside.focus())
    expect(input(), '失焦即提交,框该收了').toBe(null)
    expect(document.activeElement, '人点到哪儿焦点就该留在哪儿').toBe(outside)
  })
})
