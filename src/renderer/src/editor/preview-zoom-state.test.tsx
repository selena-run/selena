// @vitest-environment jsdom
//
// 钉住 `useWheelZoom` 的**状态机**:连着轻点必须一档一档来回,而不是切一次就卡住。
//
// ── 这条测试为什么存在(2026-09-09 真机 bug)────────────────────────────────────────
// 用户的原话:「第一次点击会放大,再点击缩小后,**再点击就没有效果了**,而且可以看到那个放大
// 比例的地方有闪动」。真机日志(`SELENA_GESTURE_DEBUG=1`)是这样的:
//
//     tap pt=1003,235 hit=预览@1.5   ← 第 1 下 1 → 1.5 ✅
//     tap pt=1003,235 hit=预览@1     ← 第 2 下 1.5 → 1 ✅
//     tap pt=1003,235 hit=预览@1     ← 第 3 下起,连 5 次都还是 1
//
// ── 根因(2026-09-09 定死,`SELENA_GESTURE_DEBUG=1` 的真机日志由调用栈直接指认)──────
// 不是状态机,是**轻点手势的伴生 wheel**。macOS 的 smart magnify 除了 `gestureDoubleTap`,
// Chromium 还会补发一条 `ctrlKey: true`、`deltaY: 0` 的 wheel;而 `deltaY: 0` 算出来的新倍率
// 就等于当前倍率 —— 一次什么都不改的缩放,可它照样会先掐掉正在跑的动画、再把 `targetRef`
// 按回当前档:
//
//     +4993895ms zoomTo#3 to=1.5 ms=220 by=Object.toggle
//     +4993929ms zoomTo#3 to=1   ms=0   by=HTMLDivElement.onWheel   ← 这一下
//     +4993930ms runZoom#3 done 1→1 transform=(none)
//
// 修在 preview-zoom.tsx 的 `onWheel`:`deltaY === 0` 原地退回。**下面那条带 ★ 的 wheel 测试
// 就是这个 bug 的回归测试** —— 把那道闸门去掉它立刻变红(试过)。
//
// ⚠️ 而"连点五下"那三条**复现不出**这个 bug,别把它们当回归测试读:tapZoomAt 那条路里没有
//    wheel 事件。它们钉的是**正向行为**(连着轻点一档一档交替、`scale` state 跟着走),这条链
//    上任何一环把状态写死(读错 ref、忘了更新、把中间值当终值)都会红。
//    同理,`targetRef` 那处"去掉渲染期写回"的改动在这个宿主里也验不出来:实测把旧形状那行
//    `targetRef.current = scale` 加回去,下面的测试照样全绿 —— `act()` 会把 `setScale` 同步
//    flush,那行同步于是是个恒等式。它是**预防性**改动,不是已证实的修复。
//
// ⚠️ jsdom 没有排版:rect 全 0、`scrollWidth === clientWidth`。所以这里**不测**画面几何
//    (那半边靠 zoom-focal.test.ts 的不动点算术 + 真机),只测"该切到哪一档"这条状态链。
//    动画走 `animateProgress`,jsdom 里没有 matchMedia、rAF 时间戳又和 performance.now 不同
//    基 —— 都由 zoom-focal.ts 自己兜住(见那份测试),这里只需要 act() 把帧冲干净。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { useWheelZoom } from './preview-zoom'
import { __setPointerForTest, tapZoomAt } from '../gesture-zoom'
import { ZOOM_LAYER_ATTR } from './preview-zoom'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** 一块最小的预览面板:容器 + 缩放层(真实结构见 editor/index.tsx 那 7 个挂点)。 */
function Probe({ onScale }: { onScale?: (s: number) => void }): React.ReactElement {
  const { scale, containerRef } = useWheelZoom('预览')
  onScale?.(scale)
  return (
    <div ref={containerRef} data-testid="host">
      <div {...{ [ZOOM_LAYER_ATTR]: '' }} />
    </div>
  )
}

let host: HTMLDivElement
let root: Root
/** 命中判定要 rect 非 0(pickTapZoom 会滤掉 0 宽高的幽灵容器),jsdom 得手动喂。 */
function stubRects(): void {
  for (const el of Array.from(document.querySelectorAll('div'))) {
    el.getBoundingClientRect = (): DOMRect => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
  }
}

/** 轻点一下 —— 走的是真实入口(登记表 → pickTapZoom → toggle),不是直接调 hook。 */
function tap(): number | null {
  let r: { label: string; scale: number } | null = null
  act(() => {
    r = tapZoomAt({ x: 400, y: 300 })
  })
  return r ? (r as { scale: number }).scale : null
}

beforeEach(() => {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  __setPointerForTest({ x: 400, y: 300 })
  vi.spyOn(console, 'debug').mockImplementation(() => {})
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  __setPointerForTest(null)
  vi.restoreAllMocks()
})

describe('useWheelZoom 的轻点状态机', () => {
  it('连着轻点五下:1 → 1.5 → 1 → 1.5 → 1(不许切一次就卡住)', () => {
    act(() => root.render(<Probe />))
    stubRects()
    expect(tap()).toBe(1.5)
    expect(tap()).toBe(1)
    // ⚠️ 真机上从这一下开始就不动了,但这里复现不出来 —— 病根是伴生 wheel(见文件头),
    //    而 tapZoomAt 这条路上没有 wheel。这三条是正向行为,不是那个 bug 的回归测试。
    expect(tap()).toBe(1.5)
    expect(tap()).toBe(1)
    expect(tap()).toBe(1.5)
  })

  /** 那块容器(`containerRef` 挂上去的那个)。wheel 得派在它身上,监听器就装在那儿。 */
  function zoomHost(): Element {
    const el = document.querySelector('[data-testid="host"]')
    if (!el) throw new Error('容器没画出来 —— Probe 的结构变了?')
    return el
  }

  /** 派一条 ctrl+wheel(= Chromium 眼里的触控板捏合)。 */
  function ctrlWheel(deltaY: number): void {
    act(() => {
      zoomHost().dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY, bubbles: true, cancelable: true }))
    })
  }

  it('★ 轻点伴生的 deltaY=0 ctrl+wheel 不许把刚切的那一档顶回去(2026-09-09 真机根因)', () => {
    act(() => root.render(<Probe />))
    stubRects()
    expect(tap()).toBe(1.5)
    // macOS smart magnify 补发的那一条。少了 onWheel 里的 `deltaY === 0` 闸门,它会把
    // targetRef 按回 1 —— 于是下一下轻点又算出 1.5,方向再也不换(真机上那个样子)。
    ctrlWheel(0)
    expect(tap()).toBe(1)
  })

  it('真捏合(deltaY 非 0)照样生效 —— 上面那道闸门不许把捏合一起挡掉', () => {
    const seen: number[] = []
    act(() => root.render(<Probe onScale={(s) => seen.push(s)} />))
    stubRects()
    // 指数映射:1 * exp(100/100) = e。这里只关心"倍率真的动了、而且是放大方向"。
    ctrlWheel(-100)
    expect(seen[seen.length - 1]).toBeGreaterThan(2)
  })

  it('scale state 跟着一起走(角标上那个百分比读的是它)', () => {
    const seen: number[] = []
    act(() => root.render(<Probe onScale={(s) => seen.push(s)} />))
    stubRects()
    tap()
    expect(seen[seen.length - 1]).toBe(1.5)
    tap()
    expect(seen[seen.length - 1]).toBe(1)
  })

  it('中间插一次重渲染,下一下轻点仍然换档(哨兵 —— 那个 bug 在这里造不出来,见文件头)', () => {
    act(() => root.render(<Probe />))
    stubRects()
    expect(tap()).toBe(1.5)
    // 本想用这条造出"渲染把 ref 拨回旧档",造不出来(act 下 `scale` 已是新值)。
    act(() => root.render(<Probe />))
    stubRects()
    expect(tap()).toBe(1)
  })
})
