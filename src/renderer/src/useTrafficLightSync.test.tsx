// @vitest-environment jsdom
//
// 红黄绿灯跟随 —— 渲染层这一侧的状态机。跟 useRightPane.test.tsx 一个路子:真挂载
// createRoot + act(),用一个不渲染任何东西的 Probe 组件把 hook 挂起来。
//
// 钉的是**四件肉眼和 e2e 都不容易发现的事**:
//   ① 非 darwin 一个字都不报(别的平台没有这组按钮);
//   ② 四份 `.brand__mark` 里挑**有尺寸的那一份** —— 第一份是 `--selena`,在别的皮下
//      `display: none`,取第一个会报一个全 0 的盒,灯当场跳到窗口左上角;
//   ③ **值没变也要重报**。这条是整件事的命门:改 zoom 时磁贴的 CSS-px 中心恰恰**不变**
//      (变的是 CSS px → 点的换算比),谁哪天顺手加一句"值没变就 return"来省 IPC,
//      ⌘+/⌘- 这一档就会**静默**退回修之前的样子 —— 没有报错、没有日志,只是又不齐了。
//      用户 2026-09-16 报的就是这个症状。
//   ④ 卸载后不再报(ResizeObserver / resize / MutationObserver 三个源都要断干净)。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useTrafficLightSync } from './useTrafficLightSync'

// ── rAF:排队 + 手动 flush ────────────────────────────────────────────────────
// 不用"同步立刻执行"的桩:hook 里的合帧守卫是 `frame = requestAnimationFrame(...)`,
// 同步桩会让回调在赋值**之前**就把 frame 清零,于是 frame 永远停在一个非 0 的陈旧 id 上,
// 后面每一次 schedule() 都被守卫挡掉 —— 测出来的是桩的毛病,不是代码的。
let rafQueue: FrameRequestCallback[] = []
function flushRaf(): void {
  const queued = rafQueue
  rafQueue = []
  for (const cb of queued) cb(0)
}

/** ResizeObserver 的桩,顺带把回调捞出来,好在测试里手动烧一次。 */
let roCallbacks: ResizeObserverCallback[] = []
let roDisconnects = 0

let reportBrandMark: ReturnType<typeof vi.fn>
let root: Root | null = null
let host: HTMLDivElement

/** 造一枚 `.brand__mark`,`rect` 为 null 表示「这一份被 CSS 藏掉了」(尺寸全 0)。 */
function appendMark(parent: HTMLElement, rect: { top: number; height: number } | null): void {
  const el = document.createElement('span')
  el.className = 'brand__mark'
  el.getBoundingClientRect = ((): DOMRect =>
    ({
      top: rect?.top ?? 0,
      height: rect?.height ?? 0,
      width: rect ? 32 : 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({})
    }) as DOMRect) as HTMLElement['getBoundingClientRect']
  parent.appendChild(el)
}

/** 顶栏骨架:`.titlebar > .brand > .brand__mark ×N`。`marks` 按顺序给每一份的矩形。 */
function buildTitlebar(marks: Array<{ top: number; height: number } | null>): void {
  host = document.createElement('div')
  host.innerHTML = '<header class="titlebar"><button class="brand"></button></header>'
  document.body.appendChild(host)
  const brand = host.querySelector('.brand') as HTMLElement
  for (const m of marks) appendMark(brand, m)
}

function Probe(): null {
  useTrafficLightSync()
  return null
}

async function mount(): Promise<void> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root!.render(<Probe />)
  })
}

beforeEach(() => {
  rafQueue = []
  roCallbacks = []
  roDisconnects = 0
  document.body.innerHTML = ''
  document.documentElement.dataset.platform = 'darwin'

  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback): number => rafQueue.push(cb))
  vi.stubGlobal('cancelAnimationFrame', (): void => {})
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push(cb)
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {
        roDisconnects++
      }
    }
  )
  // jsdom 没有 document.fonts。hook 里用的是可选链 + `.ready.then`,给个立刻 resolve 的。
  Object.defineProperty(document, 'fonts', { value: { ready: Promise.resolve() }, configurable: true })

  reportBrandMark = vi.fn()
  ;(window as unknown as { api: unknown }).api = { titlebar: { reportBrandMark } }
})

afterEach(async () => {
  if (root) {
    const r = root
    await act(async () => {
      r.unmount()
    })
    root = null
  }
  vi.unstubAllGlobals()
})

describe('useTrafficLightSync', () => {
  it('★ 非 darwin 一个字都不报', async () => {
    document.documentElement.dataset.platform = 'linux'
    buildTitlebar([{ top: 4, height: 32 }])
    await mount()
    flushRaf()
    expect(reportBrandMark).not.toHaveBeenCalled()
  })

  it('★ 四份 mark 里挑有尺寸的那一份,不是第一份', async () => {
    // 第一份是 `--selena`,倒影皮下被藏掉(尺寸全 0);真正显出来的是第三份。
    buildTitlebar([null, null, { top: 4, height: 32 }, null])
    await mount()
    flushRaf()
    // 中心 = 4 + 32/2 = 20
    expect(reportBrandMark).toHaveBeenCalledWith({ centerY: 20 })
  })

  it('★ 一份都没有尺寸时不报(而不是报 NaN/0)', async () => {
    buildTitlebar([null, null])
    await mount()
    flushRaf()
    expect(reportBrandMark).not.toHaveBeenCalled()
  })

  it('★★ 值没变也要重报 —— zoom 那一档全靠这条', async () => {
    buildTitlebar([{ top: 4, height: 32 }])
    await mount()
    flushRaf()
    expect(reportBrandMark).toHaveBeenCalledTimes(1)

    // 改 zoom ⇒ 视口 CSS px 尺寸变 ⇒ resize。磁贴的 CSS-px 中心**一点没变**,但主进程
    // 必须重新拿新的 zoomFactor 换算一次,所以这一趟必须照报不误。
    window.dispatchEvent(new Event('resize'))
    flushRaf()
    expect(reportBrandMark).toHaveBeenCalledTimes(2)
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 20 })
  })

  it('★ 换皮(data-skin 变)会重报新的中心', async () => {
    const marks: Array<{ top: number; height: number } | null> = [{ top: 4, height: 32 }]
    buildTitlebar(marks)
    await mount()
    flushRaf()
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 20 })

    // 换皮:条高从 40 变 47,磁贴被 margin-top 推下去,中心 20 → 26。
    const mark = host.querySelector('.brand__mark') as HTMLElement
    mark.getBoundingClientRect = ((): DOMRect =>
      ({ top: 10, height: 32, width: 32, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect) as HTMLElement['getBoundingClientRect']
    document.documentElement.dataset.skin = 'selena'
    // MutationObserver 是微任务派发的,让它跑一轮。
    await act(async () => {})
    flushRaf()
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 26 })
  })

  it('★ ResizeObserver 烧一次也会重报', async () => {
    buildTitlebar([{ top: 4, height: 32 }])
    await mount()
    flushRaf()
    const before = reportBrandMark.mock.calls.length
    expect(roCallbacks.length).toBeGreaterThan(0)
    roCallbacks[0]([], {} as ResizeObserver)
    flushRaf()
    expect(reportBrandMark.mock.calls.length).toBe(before + 1)
  })

  // 2026-12-01:全屏阅读铺满后顶栏被盖住,灯还对着底下的磁贴(中心 26),而顶上那条全屏工具条
  // 中心在 16 上下 —— 灯明显偏下。
  it('★ 全屏阅读铺满时对着 `.is-docfull > .editor__bar` 居中;退出回到磁贴', async () => {
    buildTitlebar([{ top: 10, height: 32 }]) // 磁贴中心 26
    const full = document.createElement('div')
    full.className = 'editor__main'
    const bar = document.createElement('div')
    bar.className = 'editor__bar'
    bar.getBoundingClientRect = ((): DOMRect =>
      ({ top: 0, height: 32, width: 800, left: 0, right: 800, bottom: 32, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect) as HTMLElement['getBoundingClientRect']
    full.appendChild(bar)
    document.body.appendChild(full)

    await mount()
    flushRaf()
    // 没铺满:同样有 `.editor__bar`,但不该被它骗走。
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 26 })

    full.classList.add('is-docfull')
    window.dispatchEvent(new Event('selena:traffic-lights-remeasure'))
    flushRaf()
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 16 })

    full.classList.remove('is-docfull')
    window.dispatchEvent(new Event('selena:traffic-lights-remeasure'))
    flushRaf()
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 26 })
  })

  it('★ 铺满那层后长出工具条(载入中 → 正文)也会改对着它', async () => {
    buildTitlebar([{ top: 10, height: 32 }])
    const full = document.createElement('div')
    full.className = 'editor is-docfull'
    document.body.appendChild(full)

    await mount()
    flushRaf()
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 26 })

    const bar = document.createElement('div')
    bar.className = 'editor__bar'
    bar.getBoundingClientRect = ((): DOMRect =>
      ({ top: 0, height: 28, width: 800, left: 0, right: 800, bottom: 28, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect) as HTMLElement['getBoundingClientRect']
    full.appendChild(bar)
    await act(async () => {}) // MutationObserver 走微任务
    flushRaf()
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 14 })
  })

  // 2026-12-03:工具条底下那道 1px 分隔线不算进居中范围 —— 按钮在线上面那块里居中。
  it('★ 全屏工具条按边框以内居中(底边 1px 分隔线不算)', async () => {
    buildTitlebar([{ top: 10, height: 32 }])
    const full = document.createElement('div')
    full.className = 'editor is-docfull'
    const bar = document.createElement('div')
    bar.className = 'editor__bar'
    bar.style.borderBottom = '1px solid red'
    bar.getBoundingClientRect = ((): DOMRect =>
      ({ top: 0, height: 32, width: 800, left: 0, right: 800, bottom: 32, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect) as HTMLElement['getBoundingClientRect']
    full.appendChild(bar)
    document.body.appendChild(full)

    await mount()
    flushRaf()
    expect(reportBrandMark).toHaveBeenLastCalledWith({ centerY: 15.5 })
  })

  it('★ 卸载后三个源都断干净,不再报', async () => {
    buildTitlebar([{ top: 4, height: 32 }])
    await mount()
    flushRaf()
    const before = reportBrandMark.mock.calls.length

    const r = root!
    await act(async () => {
      r.unmount()
    })
    root = null

    expect(roDisconnects).toBeGreaterThan(0)
    window.dispatchEvent(new Event('resize'))
    document.documentElement.dataset.skin = 'mint'
    await act(async () => {})
    flushRaf()
    expect(reportBrandMark.mock.calls.length).toBe(before)
  })
})
