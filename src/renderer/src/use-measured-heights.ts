// 聊天虚拟滚动的"测量"那一半——`chat-rows.ts` 只管纯算术，高度从哪来是这个 hook 的事。
//
// 承接 设计文档 阶段 1:"配一个 useMeasuredHeights
// 一类的 hook：给窗口内已挂载的每一行接 ResizeObserver，高度变了就回写进上面的缓存"。
//
// ⚠️ 一个 `ResizeObserver` 实例观察多个元素，不是每行各开一个——浏览器对"单个 RO、批量
// entries"有优化(一次 layout 之后一次性交付所有变化),几百个 RO 实例反而更贵，而窗口
// 加上 overscan 同时挂载的行正好是"几十到几百"这个量级。
//
// ⚠️ `measureRef(id)` 对同一个 `id` 要跨渲染返回**同一个**函数引用：React 的 ref 回调只要
// 引用变了就会先拿旧元素调一次 `null`、再拿新元素调一次新引用——如果每次渲染都新建一个
// 闭包(比如直接写 `ref={(el) => ...}`),每一帧都会把这一行 unobserve 再 observe 一遍，
// 白白抵消掉"只观察一次"的收益。这里用一个按 id 缓存回调的 Map 保证引用稳定。

import { useCallback, useEffect, useRef, useState } from 'react'
import { chatRowHeight, createChatHeights, setChatRowHeight, type ChatRowHeights } from './chat-rows'

export interface MeasuredHeights {
  /** 这一帧要用来算前缀和/窗口的高度表快照。 */
  heights: ChatRowHeights
  /** 挂到每一行最外层元素上的 ref 回调，按行 id 取——同一个 id 每次拿到的是同一个函数。 */
  measureRef: (id: number) => (el: HTMLElement | null) => void
  /**
   * 一次性回填一批**别处量到的**高度(不经过 ResizeObserver)。给"选区扩容收回"那一下用:
   * 全量渲染时每一行都在 DOM 里,真实高度现成可读,收回窗口化之前灌进来,垫片就不再按
   * 80px/行去估 —— 见 chat-views.tsx `collapseExpand` 的头注。
   */
  record: (entries: Iterable<readonly [number, number]>) => void
}

export function useMeasuredHeights(estimate?: number): MeasuredHeights {
  const [heights, setHeights] = useState<ChatRowHeights>(() => createChatHeights(estimate))
  const roRef = useRef<ResizeObserver | null>(null)
  const idToEl = useRef(new Map<number, Element>())
  const elToId = useRef(new Map<Element, number>())
  const cbCache = useRef(new Map<number, (el: HTMLElement | null) => void>())

  // 首次渲染时建一个,存进 useRef 而不是 useState——它是"怎么测"的机制,不是要展示的数据,
  // 不该参与渲染那份 state 的相等性判断。
  if (!roRef.current) {
    roRef.current = new ResizeObserver((entries) => {
      setHeights((prev) => {
        let next = prev
        for (const e of entries) {
          const id = elToId.current.get(e.target)
          if (id === undefined) continue
          const box = e.borderBoxSize?.[0]
          const px = box ? box.blockSize : e.target.getBoundingClientRect().height
          next = setChatRowHeight(next, id, Math.round(px))
        }
        return next
      })
    })
  }
  // 上面那块 `if` 在这个函数体真正返回 JSX(从而 measureRef 有机会被当 ref 调用)之前
  // 必然跑过——`ro` 从此往后不会再是 null,这个局部变量替 useCallback 的闭包省掉一次
  // 非空断言。
  const ro = roRef.current

  // P4-9:卸载时兜底 disconnect。理论上每行的 ref 回调在自己那个元素卸载时已经 unobserve
  // 过了(React 卸载整棵树时会给每个 ref 回调传一次 null),这条本该已经清空——但那条链路
  // 依赖"每个 ref 回调都被调用到",万一中途扔了 StrictMode 之外的某种边界(比如父组件用
  // `key` 整棵换掉、不走逐行 unmount),裸的 RO 实例、还有 idToEl/elToId 这两张表就会跟着
  // 泄漏到下一份 heights 里。这里按标准生命周期兜一次底,不依赖那条链路走没走完。
  useEffect(() => {
    const idToElMap = idToEl.current
    const elToIdMap = elToId.current
    return () => {
      ro.disconnect()
      idToElMap.clear()
      elToIdMap.clear()
    }
  }, [ro])

  const measureRef = useCallback((id: number) => {
    const cached = cbCache.current.get(id)
    if (cached) return cached
    const cb = (el: HTMLElement | null): void => {
      const prevEl = idToEl.current.get(id)
      if (prevEl) {
        ro.unobserve(prevEl)
        elToId.current.delete(prevEl)
        idToEl.current.delete(id)
      }
      if (el) {
        idToEl.current.set(id, el)
        elToId.current.set(el, id)
        ro.observe(el)
      }
    }
    cbCache.current.set(id, cb)
    return cb
  }, [ro])

  const record = useCallback((entries: Iterable<readonly [number, number]>) => {
    const list = [...entries]
    if (list.length === 0) return
    setHeights((prev) => {
      // 一千行逐条走 setChatRowHeight 会复制一千次 Map —— 这里只复制一次;一个都没变就
      // 原样返回旧引用(同 setChatRowHeight 的短路语义,useState 靠它跳过重渲)。
      let known: Map<number, number> | null = null
      for (const [id, px] of list) {
        if ((known ?? prev.known).get(id) === px) continue
        known ??= new Map(prev.known)
        known.set(id, px)
      }
      return known ? { known, estimate: prev.estimate } : prev
    })
  }, [])

  return { heights, measureRef, record }
}

/** 测试/合成场景里想跳过真实 `ResizeObserver`、直接摆一份已知高度表时用——不经过 hook。 */
export function heightsFromKnown(entries: ReadonlyArray<[number, number]>, estimate?: number): ChatRowHeights {
  let h = createChatHeights(estimate)
  for (const [id, px] of entries) h = setChatRowHeight(h, id, px)
  return h
}

export { chatRowHeight }
