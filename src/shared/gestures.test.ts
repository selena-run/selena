// 两个手势的**判据**。这三条各自的失效都是"看起来手势没生效",而三种病因完全不同 ——
// 分不开就只能在真机上反复瞎点(而这个仓的开发机是 Linux,压根发不出这两个 NSEvent):
//   · navOfSwipe 写反 —— 右扫变成前进,人以为"这台机器的手势方向是反的";
//   · nextTapZoom 只认"精确等于 1" —— 捏合停在 1.07 时再轻点会**继续放大**,而人要的是还原;
//   · makeTapGate 的窗口 —— 一次手势来两条事件时会切两档 = 放大完立刻自己还原。
import { describe, it, expect } from 'vitest'
import { navOfSwipe, nextTapZoom, makeTapGate, TAP_ZOOM, TAP_DEDUP_MS } from './gestures'

describe('navOfSwipe', () => {
  it('右扫 = 后退,左扫 = 前进(和 macOS 上所有浏览器一致)', () => {
    expect(navOfSwipe('right')).toBe('back')
    expect(navOfSwipe('left')).toBe('forward')
  })

  it('上下刻意不接 —— 那是系统的"切换空间"语义', () => {
    expect(navOfSwipe('up')).toBeNull()
    expect(navOfSwipe('down')).toBeNull()
  })

  it('没见过的值(Electron 换了取值 / 载荷是 undefined)不当成方向', () => {
    expect(navOfSwipe(undefined)).toBeNull()
    expect(navOfSwipe('')).toBeNull()
    expect(navOfSwipe(0)).toBeNull()
    expect(navOfSwipe({ direction: 'right' })).toBeNull()
  })
})

describe('nextTapZoom', () => {
  it('原大 → 放大一档;放大态 → 还原', () => {
    expect(nextTapZoom(1)).toBe(TAP_ZOOM)
    expect(nextTapZoom(TAP_ZOOM)).toBe(1)
  })

  it('捏合停在 1 附近的零碎倍率 → 还原,而不是"再放大一点"', () => {
    // 1.07 是捏合手势很容易停住的位置。判据是「离 1 远不远」,不是「精确等于 1」。
    expect(nextTapZoom(1.07)).toBe(1)
    expect(nextTapZoom(0.5)).toBe(1)
    expect(nextTapZoom(8)).toBe(1)
  })

  it('1 的容差是 0.01 —— 边界两侧分得开', () => {
    expect(nextTapZoom(1.005)).toBe(TAP_ZOOM) // 窗口之内:仍算"原大"
    expect(nextTapZoom(1.02)).toBe(1) // 窗口之外:算"缩过了",该还原
  })

  it('倍率可注入(预览那半边将来要换档时不必改这里)', () => {
    expect(nextTapZoom(1, 2)).toBe(2)
    expect(nextTapZoom(2, 2)).toBe(1)
  })
})

describe('makeTapGate', () => {
  it('窗口之内的第二下被吃掉,之外的放行', () => {
    const pass = makeTapGate(250)
    expect(pass(1000)).toBe(true)
    expect(pass(1000 + 249)).toBe(false)
    expect(pass(1000 + 250)).toBe(true)
  })

  it('第一下永远放行(哪怕 now 是 0)—— last 的初值不能是 0', () => {
    expect(makeTapGate()(0)).toBe(true)
    expect(makeTapGate()(-1)).toBe(true)
  })

  it('被吃掉的那些**不**推进窗口 —— 否则一串同源事件能把闸永远顶住', () => {
    const pass = makeTapGate(250)
    expect(pass(0)).toBe(true)
    expect(pass(200)).toBe(false) // 被吃
    expect(pass(240)).toBe(false) // 被吃
    // 若上面那两下推进了 last,这一下(距 240 只 20ms)会被误吃。
    expect(pass(260)).toBe(true)
  })

  it('两个闸各自记账,互不影响(每块 webContents 一个)', () => {
    const a = makeTapGate(250)
    const b = makeTapGate(250)
    expect(a(1000)).toBe(true)
    expect(b(1000)).toBe(true)
    expect(a(1100)).toBe(false)
    expect(b(1100)).toBe(false)
  })

  it('默认窗口就是 TAP_DEDUP_MS', () => {
    const pass = makeTapGate()
    expect(pass(0)).toBe(true)
    expect(pass(TAP_DEDUP_MS - 1)).toBe(false)
    expect(pass(TAP_DEDUP_MS)).toBe(true)
  })
})
