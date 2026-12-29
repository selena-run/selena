// @vitest-environment jsdom
//
// 历史侧栏的 memo 能不能真省下来(optimization-review-2026-10-30 §4 P4)。
//
// HistorySidebar 包了 memo,但 memo 只在**每个 prop 都是稳定引用**时才有用 —— 其中三样出自
// useHistory:`sessions`(按标签筛过的那份)、`allTags`、`onHistorySashDown`。以前它们每次渲染
// 都新造一份,于是 App 每帧 flush 侧栏照样跟着重渲。这里钉的是:**父组件重渲、而 useHistory
// 的输入没变时,这三样的身份不变**;输入真变了(筛选换了)时 `sessions` 跟着换。
//
// ⚠️ App 那一侧的 onOpen/onNew/onDelete 稳定化在 App.tsx 里,这份单测够不着,靠 e2e。

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { SessionSummary } from '../../shared/agent'

const row = (id: string, tags: string[]): SessionSummary => ({
  id,
  title: id,
  realTitle: true,
  mtime: 1_700_000_000_000,
  tags
})
const LIST = [row('a', ['x']), row('b', ['y', 'x']), row('c', [])]

;(window as unknown as { api: unknown }).api = {
  platform: 'darwin',
  agent: { sessions: () => Promise.resolve({ sessions: LIST }) }
}
;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { useHistory } = await import('./useHistory')
type H = ReturnType<typeof useHistory>

let host: HTMLDivElement
let root: Root
const seen: H[] = []

function Probe({ tick }: { tick: number }): null {
  void tick // 只为了让父组件能逼它重渲
  seen.push(useHistory(null, 'p1', true))
  return null
}

beforeEach(() => {
  seen.length = 0
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  host.remove()
})

describe('useHistory 递给 memo 侧栏的东西身份稳定', () => {
  it('父组件重渲、输入没变 ⇒ sessions / allTags / onHistorySashDown 都是同一个引用', async () => {
    await act(async () => {
      root.render(<Probe tick={0} />)
      await Promise.resolve()
    })
    const a = seen[seen.length - 1]
    expect(a.allTags).toEqual(['x', 'y']) // 先确认列表真的到了,不是两份空数组在比
    await act(async () => {
      root.render(<Probe tick={1} />)
      await Promise.resolve()
    })
    const b = seen[seen.length - 1]
    expect(b).not.toBe(a)
    expect(b.allTags).toBe(a.allTags)
    expect(b.sessions).toBe(a.sessions)
    expect(b.onHistorySashDown).toBe(a.onHistorySashDown)
  })

  it('有标签筛选时也稳定;换筛选 ⇒ sessions 换成新的一份', async () => {
    await act(async () => {
      root.render(<Probe tick={0} />)
      await Promise.resolve()
    })
    await act(async () => {
      seen[seen.length - 1].setTagFilter('x')
      await Promise.resolve()
    })
    const a = seen[seen.length - 1]
    expect(a.sessions.map((s) => s.id)).toEqual(['a', 'b'])
    await act(async () => {
      root.render(<Probe tick={1} />)
      await Promise.resolve()
    })
    const b = seen[seen.length - 1]
    expect(b.sessions).toBe(a.sessions) // 筛选态下以前每次渲染都 filter 出一份新的
    await act(async () => {
      b.setTagFilter('y')
      await Promise.resolve()
    })
    const c = seen[seen.length - 1]
    expect(c.sessions).not.toBe(b.sessions)
    expect(c.sessions.map((s) => s.id)).toEqual(['b'])
  })
})
