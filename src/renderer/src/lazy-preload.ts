// `React.lazy` + 预取:模块已经到手时,首次渲染**同步**拿到组件,不经过 Suspense 占位。
//
// 只提前 `import()` 不够:lazy 仍要等一个微任务,这一拍 React 已经把占位提交上去了,而占位
// 换成正文有 300ms 的节流(react-dom 的 globalMostRecentFallbackTime + 300)——首次跳待办页
// 卡的那一下大半是它(2026-12-23 实测 456ms,第二次 29ms)。
// 所以到手之后给 lazy 一个**同步 thenable**:lazyInitializer 调完 then 会当场再看一眼状态。

import { lazy, type ComponentType, type LazyExoticComponent } from 'react'

type Mod<P> = { default: ComponentType<P> }

export type PreloadableComponent<P> = LazyExoticComponent<ComponentType<P>> & {
  /** 提前取模块。失败不抛 —— 真渲染到时会照常重取,由那里的错误边界报。 */
  preload: () => Promise<void>
}

export function lazyWithPreload<P>(load: () => Promise<Mod<P>>): PreloadableComponent<P> {
  let ready: Mod<P> | null = null
  let pending: Promise<void> | null = null
  const Lazy = lazy<ComponentType<P>>(() => {
    const mod = ready
    if (!mod) return load()
    return { then: (ok: (m: Mod<P>) => void) => ok(mod) } as unknown as Promise<Mod<P>>
  })
  return Object.assign(Lazy, {
    preload: () =>
      (pending ??= load().then(
        (m) => {
          ready = m
        },
        () => {
          pending = null
        }
      ))
  })
}
