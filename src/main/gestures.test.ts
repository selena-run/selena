// 主进程这一侧的**接线**。纯判据在 shared/gestures.test.ts,这一份钉的是三件只有接线才会错的事:
//   ① 非 macOS 一律不挂监听 —— `input-event` 是每条输入都过一趟 JS(鼠标一动 ~120 条/秒),
//      挂了纯是白烧主进程 CPU,而这块 CPU 还要跑 Agent SDK。这条**看不见**:多挂了照样能用,
//      只是慢,所以只有测试能拦住。
//   ② 筛 `gestureDoubleTap` 那一条 + 去重闸真的串起来了(不是"筛对了但闸没接")。
//   ③ cursorInContent 的窗外判定 —— 横扫的载荷里没有坐标,"这一下该给预览还是给跳转环"
//      全靠它;判松了就会把指针在窗外时的横扫也派给预览。
//
// `process.platform` 用 defineProperty 顶掉,而不是靠 `SELENA_GESTURE_DEBUG=1` 放行:后者会
// 把 `[gesture]` 那些行打进测试输出,而那些行是真机定性唯一的判据,不该被单测噪声污染。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const { cursor, bounds } = vi.hoisted(() => ({
  cursor: { pt: { x: 0, y: 0 } as { x: number; y: number } | null },
  bounds: { b: { x: 0, y: 0, width: 0, height: 0 } as Record<string, number> | null }
}))
vi.mock('electron', () => ({
  screen: {
    getCursorScreenPoint: (): { x: number; y: number } => {
      if (!cursor.pt) throw new Error('no screen')
      return cursor.pt
    }
  }
}))

import { attachDoubleTap, attachSwipe, cursorInContent, isDoubleTapEvent } from './gestures'
import type { BaseWindow, WebContents } from 'electron'

// ⚠️ 监听器条数用 `subs` 这个**数组**往外递,不是 `listeners: number`:后者一解构就把 getter
// 求了值(永远是挂之前的 0),那条"非 macOS 不挂"的断言会假通过。
/** 一块假 webContents:只要 `on` 能记住监听器 + 一个 id。 */
function fakeWc(): {
  wc: WebContents
  emit: (ev: unknown) => void
  subs: Array<(e: unknown, ev: unknown) => void>
} {
  const subs: Array<(e: unknown, ev: unknown) => void> = []
  const wc = {
    id: 7,
    on: (name: string, fn: (e: unknown, ev: unknown) => void) => {
      if (name === 'input-event') subs.push(fn)
      return wc
    }
  }
  return {
    wc: wc as unknown as WebContents,
    emit: (ev: unknown) => subs.forEach((fn) => fn({}, ev)),
    subs
  }
}

/** 一扇假窗:`swipe` 的监听器 + 内容矩形。 */
function fakeWin(): {
  win: BaseWindow
  emit: (dir: unknown) => void
  subs: Array<(e: unknown, dir: unknown) => void>
} {
  const subs: Array<(e: unknown, dir: unknown) => void> = []
  const win = {
    on: (name: string, fn: (e: unknown, dir: unknown) => void) => {
      if (name === 'swipe') subs.push(fn)
      return win
    },
    getContentBounds: () => {
      if (!bounds.b) throw new Error('window destroyed')
      return bounds.b
    }
  }
  return {
    win: win as unknown as BaseWindow,
    emit: (dir: unknown) => subs.forEach((fn) => fn({}, dir)),
    subs
  }
}

const realPlatform = process.platform
function setPlatform(p: string): void {
  Object.defineProperty(process, 'platform', { value: p, configurable: true })
}

beforeEach(() => {
  setPlatform('darwin')
  delete process.env.SELENA_GESTURE_DEBUG
  cursor.pt = { x: 0, y: 0 }
  bounds.b = { x: 0, y: 0, width: 0, height: 0 }
})
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
})

describe('isDoubleTapEvent', () => {
  it('只认 gestureDoubleTap 这一条', () => {
    expect(isDoubleTapEvent({ type: 'gestureDoubleTap' })).toBe(true)
    // Chromium 在别的路径上还会发这些 —— 收了就等于每次点击都缩放一档。
    expect(isDoubleTapEvent({ type: 'gestureTap' })).toBe(false)
    expect(isDoubleTapEvent({ type: 'gestureTapDown' })).toBe(false)
    expect(isDoubleTapEvent({ type: 'mouseDown' })).toBe(false)
  })

  it('载荷坏了不抛(这是每条输入都要过的热路径)', () => {
    expect(isDoubleTapEvent(null)).toBe(false)
    expect(isDoubleTapEvent(undefined)).toBe(false)
    expect(isDoubleTapEvent('gestureDoubleTap')).toBe(false)
    expect(isDoubleTapEvent({})).toBe(false)
  })
})

describe('attachDoubleTap', () => {
  it('macOS 上挂一条 input-event,轻点触发回调', () => {
    const { wc, emit, subs } = fakeWc()
    const onTap = vi.fn()
    attachDoubleTap(wc, onTap, () => 1000)
    expect(subs.length).toBe(1)
    emit({ type: 'gestureDoubleTap' })
    expect(onTap).toHaveBeenCalledTimes(1)
  })

  it('别的输入事件一概不触发', () => {
    const { wc, emit } = fakeWc()
    const onTap = vi.fn()
    attachDoubleTap(wc, onTap, () => 1000)
    emit({ type: 'mouseMove' })
    emit({ type: 'gestureTap' })
    emit(null)
    expect(onTap).not.toHaveBeenCalled()
  })

  it('去重闸串上了 —— 同一下里的第二条被吃掉', () => {
    const { wc, emit } = fakeWc()
    const onTap = vi.fn()
    let now = 1000
    attachDoubleTap(wc, onTap, () => now)
    emit({ type: 'gestureDoubleTap' })
    now = 1100 // 250ms 之内 = 同一下手势
    emit({ type: 'gestureDoubleTap' })
    expect(onTap).toHaveBeenCalledTimes(1)
    now = 1400 // 人真的又点了一下
    emit({ type: 'gestureDoubleTap' })
    expect(onTap).toHaveBeenCalledTimes(2)
  })

  it('非 macOS 压根不挂监听(见文件头 ①)', () => {
    setPlatform('linux')
    const { wc, subs } = fakeWc()
    attachDoubleTap(wc, vi.fn())
    expect(subs.length).toBe(0)
  })

  it('调试档下在 Linux 也挂 —— 好让这条路能被探针驱动', () => {
    setPlatform('linux')
    process.env.SELENA_GESTURE_DEBUG = '1'
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { wc, emit, subs } = fakeWc()
    const onTap = vi.fn()
    attachDoubleTap(wc, onTap, () => 1000)
    expect(subs.length).toBe(1)
    // 调试档要印**别的低频** gesture* 事件,不只我们要的那条:真机上"到底来了什么"比
    // "我们要的那条没来"信息量大 —— 前者能分出"系统没发"和"我们筛错了"。
    emit({ type: 'gestureTwoFingerTap' })
    expect(err).toHaveBeenCalledWith(expect.stringContaining('gestureTwoFingerTap'))
    expect(onTap).not.toHaveBeenCalled()
    emit({ type: 'gestureDoubleTap' })
    expect(onTap).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalledWith(expect.stringContaining('放行'))
    err.mockRestore()
  })

  it('★ 高频手势不进日志 —— 探针的信号会被自己的噪声冲掉(见 NOISY_GESTURES)', () => {
    setPlatform('linux')
    process.env.SELENA_GESTURE_DEBUG = '1'
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { wc, emit } = fakeWc()
    attachDoubleTap(wc, vi.fn(), () => 1000)
    // 这五类是滚动/捏合的连续流,一秒上百条。真机日志只回传尾部约 200 行,印它们等于
    // 把轻点那一行冲出窗口 —— 2026-09-09 第一趟验证就这么废了一次。
    for (const t of ['gestureScrollBegin', 'gestureScrollUpdate', 'gestureScrollEnd', 'gesturePinchBegin', 'gestureFlingStart']) {
      emit({ type: t })
    }
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })

  it('★ 去重闸挡掉的那一下也留痕 —— 否则"闸门吃了"和"事件没来"在日志上没区别', () => {
    setPlatform('linux')
    process.env.SELENA_GESTURE_DEBUG = '1'
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { wc, emit } = fakeWc()
    const onTap = vi.fn()
    let t = 1000
    attachDoubleTap(wc, onTap, () => t)
    emit({ type: 'gestureDoubleTap' })
    t += 10 // 闸门窗口之内的第二下
    emit({ type: 'gestureDoubleTap' })
    expect(onTap).toHaveBeenCalledTimes(1)
    expect(err).toHaveBeenCalledWith(expect.stringContaining('去重闸挡掉'))
    err.mockRestore()
  })
})

describe('attachSwipe', () => {
  it('右扫给 back、左扫给 forward、上下不给', () => {
    const { win, emit } = fakeWin()
    const onNav = vi.fn()
    attachSwipe(win, onNav)
    emit('right')
    emit('left')
    emit('up')
    expect(onNav.mock.calls.map((c) => c[0])).toEqual(['back', 'forward'])
  })

  it('非 macOS 不挂', () => {
    setPlatform('linux')
    const { win, subs } = fakeWin()
    attachSwipe(win, vi.fn())
    expect(subs.length).toBe(0)
  })
})

describe('cursorInContent', () => {
  const { win } = fakeWin()

  it('屏幕坐标减去内容原点 = 内容坐标', () => {
    bounds.b = { x: 100, y: 50, width: 800, height: 600 }
    cursor.pt = { x: 340, y: 250 }
    expect(cursorInContent(win)).toEqual({ x: 240, y: 200 })
  })

  it('左上角算在里面,右下角那条边算在外面(半开区间)', () => {
    bounds.b = { x: 0, y: 0, width: 800, height: 600 }
    cursor.pt = { x: 0, y: 0 }
    expect(cursorInContent(win)).toEqual({ x: 0, y: 0 })
    cursor.pt = { x: 800, y: 599 }
    expect(cursorInContent(win)).toBeNull()
    cursor.pt = { x: 799, y: 600 }
    expect(cursorInContent(win)).toBeNull()
  })

  it('指针在窗外 → null(否则窗外的横扫会被派给预览)', () => {
    bounds.b = { x: 100, y: 50, width: 800, height: 600 }
    cursor.pt = { x: 50, y: 250 } // 窗左边
    expect(cursorInContent(win)).toBeNull()
    cursor.pt = { x: 340, y: 20 } // 窗上边(标题栏之上)
    expect(cursorInContent(win)).toBeNull()
  })

  it('窗口正在销毁 / 没有屏幕(headless)→ null,不抛', () => {
    bounds.b = null
    expect(cursorInContent(win)).toBeNull()
    bounds.b = { x: 0, y: 0, width: 800, height: 600 }
    cursor.pt = null
    expect(cursorInContent(win)).toBeNull()
  })
})
