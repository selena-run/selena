// @vitest-environment jsdom
//
// 「+」→「搜索项目文件」那块列表(chat-views.tsx 的 FileSearch)× 输入法(2026-12-04)。
//
// 打中文文件名时,⏎ 是**上屏**(拼音变汉字),浏览器在那一下 keydown 上置 `isComposing`。
// 原实现不看它:列表里此刻排第一的文件(上一个词的结果)会被当场附进对话 —— 而人只是在选字。
// 同族先例:tasks-search.test.tsx「输入法组合中的 ⏎ / ↓ 放行」、md-block-edit.test.tsx。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'

const findFiles = vi.fn(async (_q: string) => ['docs/头像设计.md', 'src/avatar.ts'])
;(window as unknown as { api: unknown }).api = { platform: 'darwin', fs: { findFiles } }
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.scrollIntoView = function scrollIntoView(): void {}
const { AttachMenu } = await import('./chat-views')

let host: HTMLDivElement
let root: Root
let picked: string[]

const input = (): HTMLInputElement => host.querySelector<HTMLInputElement>('.attach__search-input')!
const press = (key: string, init: KeyboardEventInit = {}): void => {
  act(() => {
    input().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }))
  })
}

beforeEach(async () => {
  vi.useFakeTimers()
  picked = []
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => {
    root.render(<AttachMenu onPickProjectFile={(p) => picked.push(p)} onUpload={() => {}} />)
  })
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="添加文件"]')!.click())
  const opt = [...host.querySelectorAll<HTMLButtonElement>('.picker__opt')].find((b) =>
    (b.textContent ?? '').includes('从项目中选择')
  )
  if (!opt) throw new Error('没找到「从项目中选择…」那一项')
  act(() => opt.click())
  // 防抖 120ms → findFiles → 列表有两行
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200)
  })
  expect(host.querySelectorAll('.attach__result')).toHaveLength(2)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  vi.useRealTimers()
})

describe('项目文件搜索 × 输入法', () => {
  it('★ 组合中的 ⏎(上屏)不附文件', () => {
    press('Enter', { isComposing: true })
    expect(picked).toEqual([])
  })

  it('★ 组合中的 ↓(翻候选)不挪列表高亮', () => {
    press('ArrowDown', { isComposing: true })
    press('Enter')
    expect(picked).toEqual(['docs/头像设计.md'])
  })

  it('对照:不在组合中的 ⏎ 照常附上当前那一个(证明上面两条的"没反应"是守卫给的)', () => {
    press('ArrowDown')
    press('Enter')
    expect(picked).toEqual(['src/avatar.ts'])
  })
})
