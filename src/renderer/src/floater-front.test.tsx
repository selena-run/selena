// @vitest-environment jsdom
//
// floater-front.ts:待办/草稿/magit 三块"铺满主区"的浮窗共用同一份"谁最近打开/聚焦"的
// 顺序表,替代原来写死的静态 z-index 分级(草稿纸固定 modal+1,永远盖住另外两个)。
// 这份测直接摆一个用了 useFrontZIndex 的小组件,验证:
//   ① 新打开的比已经打开的高
//   ② 焦点重新落回一个更早打开的容器,它会被顶到最前
//   ③ 没被摸过的退回裸的 --z-modal(和原来的静态基准一致)
//
// ⚠️ 2026-09-21:公式从"加"改成"减"(`calc(var(--z-modal) - N)`,N 越小越新)—— 摸过的
// 序号绝不能追上裸的 --z-modal 本身,否则待办/草稿纸/magit 会反超 .perm-overlay(设置/
// 权限确认),见 floater-front.ts 头部那段事故记录。下面几条断言里"更高"仍然是指真实
// z-index 更大,但从字符串里抠出来比的数字 N 是**反过来**的:N 越小,z 越大。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useRef } from 'react'
import { useFrontZIndex } from './floater-front'

function Floater({ id, active }: { id: string; active: boolean }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const zIndex = useFrontZIndex(id, active, ref)
  return (
    <div ref={ref} data-testid={id} style={{ zIndex }}>
      <input data-testid={`${id}-input`} />
    </div>
  )
}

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

function zOf(id: string): string {
  return (host.querySelector<HTMLElement>(`[data-testid="${id}"]`)?.style.zIndex ?? '').toString()
}

describe('useFrontZIndex · 三个浮窗谁最近打开/聚焦谁盖在最上面', () => {
  it('没被摸过时退回裸的 --z-modal', async () => {
    await act(async () => {
      root.render(<Floater id="untouched-a" active={false} />)
    })
    expect(zOf('untouched-a')).toBe('var(--z-modal)')
  })

  it('后打开的比先打开的高(calc(--z-modal + N),N 更大)', async () => {
    await act(async () => {
      root.render(
        <>
          <Floater id="scratch-a" active={true} />
        </>
      )
    })
    const firstZ = zOf('scratch-a')
    await act(async () => {
      root.render(
        <>
          <Floater id="scratch-a" active={true} />
          <Floater id="tasks-a" active={true} />
        </>
      )
    })
    expect(zOf('tasks-a')).not.toBe(firstZ)
    // 两个都摸过,后摸的(tasks-a)z 更高 —— 但公式是"减",抠出来的 N 反而更小。
    const n = (s: string): number => Number(s.match(/- (\d+)\)/)?.[1] ?? -1)
    expect(n(zOf('tasks-a'))).toBeLessThan(n(zOf('scratch-a')))
  })

  it('点回一个更早打开的容器,它的序号会重新顶到最前', async () => {
    await act(async () => {
      root.render(
        <>
          <Floater id="scratch-b" active={true} />
          <Floater id="tasks-b" active={true} />
        </>
      )
    })
    const n = (s: string): number => Number(s.match(/- (\d+)\)/)?.[1] ?? -1)
    expect(n(zOf('tasks-b'))).toBeLessThan(n(zOf('scratch-b')))

    // 焦点落回 scratch-b 内部的输入框 —— 它该被顶到比 tasks-b 更高(N 更小)。
    const input = host.querySelector<HTMLInputElement>('[data-testid="scratch-b-input"]')!
    await act(async () => {
      input.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    })
    expect(n(zOf('scratch-b'))).toBeLessThan(n(zOf('tasks-b')))
  })
})
