// @vitest-environment jsdom
//
// P4-9:钉 `useMeasuredHeights` 卸载时的 RO 兜底 disconnect(见 hook 里那段 `useEffect` 的
// 注释)。这条测的是"整棵树被 `root.unmount()` 一次性卸载"这个粗粒度路径 —— 不是逐行
// ref 回调各自被喂一次 `null` 那条细粒度路径(那条本来就有覆盖,这里补的是万一某种边界
// 绕过了它,兜底那行还在不在)。
//
// ResizeObserver 的 mock 用 vi.fn() 包一层而不是空函数(同 md-toc.test.tsx:47 的空实现
// 做法)——这份测试要断言的正是"卸载时 disconnect 被调用过",空实现看不出这件事。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useMeasuredHeights } from './use-measured-heights'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const observe = vi.fn()
const unobserve = vi.fn()
const disconnect = vi.fn()
;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
  observe = observe
  unobserve = unobserve
  disconnect = disconnect
}

function Probe({ ids }: { ids: number[] }): React.ReactElement {
  const { measureRef } = useMeasuredHeights()
  return (
    <div>
      {ids.map((id) => (
        <div key={id} ref={measureRef(id)} />
      ))}
    </div>
  )
}

let host: HTMLDivElement
let root: Root

beforeEach(() => {
  observe.mockClear()
  unobserve.mockClear()
  disconnect.mockClear()
  host = document.createElement('div')
  document.body.appendChild(host)
  act(() => {
    root = createRoot(host)
  })
})

afterEach(() => {
  host.remove()
})

describe('useMeasuredHeights · 卸载兜底', () => {
  it('整棵树卸载时 RO 恰好 disconnect 一次', () => {
    act(() => {
      root.render(<Probe ids={[1, 2, 3]} />)
    })
    expect(observe).toHaveBeenCalledTimes(3)
    expect(disconnect).not.toHaveBeenCalled()

    act(() => {
      root.unmount()
    })
    expect(disconnect).toHaveBeenCalledTimes(1)
  })

  it('换一批 id(逐行 unmount/remount)不会提前触发 disconnect —— 那是卸载兜底,不是逐行清理', () => {
    act(() => {
      root.render(<Probe ids={[1, 2]} />)
    })
    act(() => {
      root.render(<Probe ids={[2, 3]} />)
    })
    expect(disconnect).not.toHaveBeenCalled()
    // 行 1 被换掉那次,旧元素的 ref 回调应该照常 unobserve 过。
    expect(unobserve).toHaveBeenCalled()

    act(() => {
      root.unmount()
    })
    expect(disconnect).toHaveBeenCalledTimes(1)
  })
})

describe('useMeasuredHeights · record 批量回填', () => {
  // 给"选区扩容收回"用的那条路(chat-views.tsx 的 collapseExpand):一次灌一批真高,
  // 只产生一份新表;全都没变时原样返回旧引用,不触发重渲。
  let api: ReturnType<typeof useMeasuredHeights> | null = null
  function Rec(): null {
    api = useMeasuredHeights()
    return null
  }

  it('一批高度一次写进去,没写到的行仍按估高', () => {
    act(() => {
      root.render(<Rec />)
    })
    act(() => {
      api!.record([
        [1, 420],
        [2, 33]
      ])
    })
    expect(api!.heights.known.get(1)).toBe(420)
    expect(api!.heights.known.get(2)).toBe(33)
    expect(api!.heights.known.has(3)).toBe(false)
    act(() => {
      root.unmount()
    })
  })

  // 只钉引用不变:React 对 setState 同一引用允许"先多渲一次再 bail out"(eager-state 的已知
  // 行为),数渲染次数会误红;下游 useMemo 靠的是引用,引用没换就够了。
  it('全都和已知值相同 ⇒ 不换引用', () => {
    act(() => {
      root.render(<Rec />)
    })
    act(() => {
      api!.record([[7, 100]])
    })
    const before = api!.heights
    act(() => {
      api!.record([[7, 100]])
    })
    expect(api!.heights).toBe(before)
    act(() => {
      root.unmount()
    })
  })
})
