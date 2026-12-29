// 从水平 wheel 流里认「横扫」。整段背景在 swipe-wheel.ts 文件头(NSEventTypeSwipe 在
// Magic Mouse / 触控板默认设置下压根不来,所以判据只能落在 wheel 上)。
//
// 这份测试是这段逻辑**唯一**的判据:真机上一次横扫是几十条 wheel,肉眼没法验"到底攒了多少
// 像素""这一串算不算结束了"。四种坏法都是安静的:
//   · 阈值太低 ⇒ 横向滚一下就翻页(而人只是想看右边那截);
//   · `fired` 没撑住 ⇒ 一次横扫翻两三页(表现是"跳得太远");
//   · 边界闸漏了 ⇒ 放大后的横向滚动一路滚到头,到头那一刻突然跳页;
//   · 方向反了 ⇒ 前进后退颠倒;
//   · **上膛太晚 ⇒ 连着扫第二下没反应**(用户 2026-09-10 报的那条,见下面「连着扫」那一组)。
import { describe, it, expect } from 'vitest'
import type { SwipeNav } from '../../shared/gestures'
import {
  SWIPE_AXIS_RATIO,
  SWIPE_IDLE_MS,
  SWIPE_PX,
  SWIPE_QUIET_PX,
  feedSwipeWheel,
  newSwipeWheelState,
  type SwipeWheelState
} from './swipe-wheel'

/** 一条 wheel 的默认样子:纯横向、两头都到边(= 不能再横向滚)。 */
function ev(dx: number, over: Partial<Parameters<typeof feedSwipeWheel>[1]> = {}) {
  return { deltaX: dx, deltaY: 0, now: 1000, canScrollLeft: false, canScrollRight: false, ...over }
}

/** 一条时钟:每喂一条 wheel 走 16ms(60Hz 的滚动流),**一直连着**,永远够不到 idle。 */
function clock(t0 = 1000) {
  let t = t0
  return {
    next: () => (t += 16),
    at: () => t
  }
}

/**
 * 一次真横扫:`n` 条 `per` 像素的 wheel。回这一串里出过的 nav(应当**恰好一个**)。
 * 240px 的阈值下 6×50px 稳过(第 5 条攒够)。
 */
function swipe(s: SwipeWheelState, per: number, n: number, c: ReturnType<typeof clock>): SwipeNav[] {
  const out: SwipeNav[] = []
  for (let i = 0; i < n; i++) {
    const nav = feedSwipeWheel(s, ev(per, { now: c.next() }))
    if (nav) out.push(nav)
  }
  return out
}

/**
 * 手指抬起之后 macOS 的**惯性尾巴**:从 `from` 像素起按 `r` 单调衰减,发 `n` 条。
 * ⚠️ `from` 要**带上那一划的符号**(尾巴是同方向的余波;写成反号就成了"往回扫",
 *    那会当场触发 ⓑ 上膛,测出来的东西就不是尾巴了)。
 * 这是「只能触发一次」那个 bug 的现场 —— 它能连着发 1 秒多、相邻间隔十几毫秒,而原来那版
 * 要等 180ms 的空档才肯重新上膛。回这一串里出过的 nav(应当**一个都没有**)。
 */
function momentum(
  s: SwipeWheelState,
  from: number,
  r: number,
  n: number,
  c: ReturnType<typeof clock>
): SwipeNav[] {
  const out: SwipeNav[] = []
  let d = from
  for (let i = 0; i < n; i++) {
    d *= r
    const nav = feedSwipeWheel(s, ev(d, { now: c.next() }))
    if (nav) out.push(nav)
  }
  return out
}

describe('feedSwipeWheel', () => {
  it('攒够 SWIPE_PX 才出方向 —— 差一点点都不算', () => {
    const s = newSwipeWheelState()
    expect(feedSwipeWheel(s, ev(-(SWIPE_PX - 1)))).toBeNull()
    expect(feedSwipeWheel(s, ev(-1, { now: 1016 }))).toBe('back')
  })

  it('★ 方向:手指往右划(deltaX 为负)= 后退,反之前进', () => {
    const a = newSwipeWheelState()
    expect(feedSwipeWheel(a, ev(-300))).toBe('back')
    const b = newSwipeWheelState()
    expect(feedSwipeWheel(b, ev(300))).toBe('forward')
  })

  it('★ 一次横扫只出一个 nav —— 后面那几十条 wheel 一律哑火', () => {
    const s = newSwipeWheelState()
    expect(feedSwipeWheel(s, ev(-300))).toBe('back')
    for (let i = 1; i <= 20; i++) expect(feedSwipeWheel(s, ev(-300, { now: 1000 + i * 16 }))).toBeNull()
  })

  it('隔得够久算新的一串,可以再出一次', () => {
    const s = newSwipeWheelState()
    expect(feedSwipeWheel(s, ev(-300))).toBe('back')
    expect(feedSwipeWheel(s, ev(-300, { now: 1000 + SWIPE_IDLE_MS + 1 }))).toBe('back')
  })

  it('纵向为主的一律不算(斜着滚一下不该翻页),而且不作废这一串', () => {
    const s = newSwipeWheelState()
    expect(feedSwipeWheel(s, ev(-100, { deltaY: -300 }))).toBeNull()
    // 纵向那一下没有把这串判死:接着横向再攒够仍然算(∑dx 到 -700 ≥ 2×|∑dy|=600,横向重新占优)
    expect(feedSwipeWheel(s, ev(-600, { now: 1016 }))).toBe('back')
  })

  it('★ 横向得占到纵向的 SWIPE_AXIS_RATIO 倍 —— 横比纵大但大得不够也不算(12-09「太敏」)', () => {
    // 1.5:1 的斜滚(Magic Mouse 单指往下滚时手指走的那道弧):原来 `|dy| > |dx|` 的闸放行,
    // 横向一攒够就翻页。现在不放。
    const s = newSwipeWheelState()
    const c = clock()
    for (let i = 0; i < 20; i++) {
      expect(feedSwipeWheel(s, ev(-30, { deltaY: -20, now: c.next() }))).toBeNull()
    }
    // 对照组:同样的横向量,纵向压到倍数以内就照常出步 —— 证明上面挡住的是倍数,不是别的闸。
    const t = newSwipeWheelState()
    const d = clock()
    const out: (SwipeNav | null)[] = []
    for (let i = 0; i < 20; i++) out.push(feedSwipeWheel(t, ev(-30, { deltaY: -30 / SWIPE_AXIS_RATIO, now: d.next() })))
    expect(out.filter(Boolean)).toEqual(['back'])
  })

  it('★ 横向还能滚的时候不翻页 —— 那时横扫要的是滚动', () => {
    const back = newSwipeWheelState()
    expect(feedSwipeWheel(back, ev(-300, { canScrollLeft: true }))).toBeNull()
    const fwd = newSwipeWheelState()
    expect(feedSwipeWheel(fwd, ev(300, { canScrollRight: true }))).toBeNull()
  })

  it('★ 没到边被挡掉的那一串**整个作废** —— 一路横滚到头不许在到头那一刻突然跳页', () => {
    const s = newSwipeWheelState()
    expect(feedSwipeWheel(s, ev(-300, { canScrollLeft: true }))).toBeNull()
    // 继续滚,这会儿已经滚到最左边了(canScrollLeft 变 false)—— 仍然不许翻页。
    for (let i = 1; i <= 5; i++) {
      expect(feedSwipeWheel(s, ev(-300, { now: 1000 + i * 16, canScrollLeft: false }))).toBeNull()
    }
    // 手离开、隔一段时间再扫,那才算一次新的横扫。
    // ⚠️ 空档是相对**上一条**算的(上面循环里最后一条在 1080),不是相对这一串的头。
    expect(feedSwipeWheel(s, ev(-300, { now: 1080 + SWIPE_IDLE_MS + 1 }))).toBe('back')
  })

  it('★ 惯性尾巴不许自己冒出第二步(单调衰减 60 条,一步都不许)', () => {
    const s = newSwipeWheelState()
    const c = clock()
    expect(swipe(s, -50, 6, c)).toEqual(['back'])
    // 从 50px 起按 0.9 衰减 60 条 ≈ 手指抬起后的 1 秒。累计还有 450px(过阈值近两倍),
    // 全算进去就是白翻一页 —— 上膛之后的"安静"事件不计入横向累计,靠的就是这一条。
    expect(momentum(s, -50, 0.9, 60, c)).toEqual([])
  })

  it('一串里方向反复的话按**累积**判,不按单条判', () => {
    const s = newSwipeWheelState()
    // 先往左一点、再往右一大截:累积是往右 ⇒ forward。
    expect(feedSwipeWheel(s, ev(-40))).toBeNull()
    expect(feedSwipeWheel(s, ev(120, { now: 1016 }))).toBeNull()
    expect(feedSwipeWheel(s, ev(200, { now: 1032 }))).toBe('forward')
  })
})

// ── 连着扫(用户 2026-09-10:「目前左右扫只能触发一次」)────────────────────────────
//
// 他要的是「左扫等价于前进按钮、右扫等价于后退按钮」= 一扫一步、连点也行。挡住这件事的是
// 惯性尾巴:第二下落在尾巴里,而原来那版要 180ms 的空档才重新上膛 —— 尾巴的相邻间隔只有
// 十几毫秒,一秒内根本等不到。所以下面每一条都**刻意不给空档**(时钟一路 16ms),失败即回归。
describe('feedSwipeWheel 的重新上膛(连着扫第二下)', () => {
  it('★ ⓐ 尾巴耗完就上膛:全程没有 180ms 空档,第二下照样出一步', () => {
    const s = newSwipeWheelState()
    const c = clock()
    expect(swipe(s, -50, 6, c)).toEqual(['back'])
    expect(momentum(s, -50, 0.7, 12, c)).toEqual([]) // 12 条就衰减到 1px 以下了(50×0.7¹² ≈ 0.7)
    expect(swipe(s, -50, 6, c)).toEqual(['back']) // 第二下 —— 原来这里是 []
    expect(c.at() - 1000).toBeLessThan(SWIPE_IDLE_MS * 3) // 这一整段确实是"连着"的
  })

  it('★ ⓒ 尾巴还在流就又推了一把(增量翻倍且过 SWIPE_RISE_PX)—— 不必等尾巴耗完', () => {
    const s = newSwipeWheelState()
    const c = clock()
    expect(swipe(s, -50, 6, c)).toEqual(['back'])
    // 只放 3 条尾巴:最后一条还有 ~36px,离"安静"远得很(ⓐ 到不了)。
    expect(momentum(s, -50, 0.9, 3, c)).toEqual([])
    // 新的一划:一条 80px(≥ 上一条的两倍)⇒ 当场上膛,再攒够就出第二步。
    expect(swipe(s, -80, 3, c)).toEqual(['back'])
  })

  it('★ ⓑ 反向扫立刻上膛:后退完想前进,不用等尾巴', () => {
    const s = newSwipeWheelState()
    const c = clock()
    expect(swipe(s, -100, 3, c)).toEqual(['back'])
    // 尾巴维持在 97px 上下:ⓐ(≤4px)和 ⓒ(≥ 上一条两倍 ≈ 194px)都到不了,
    // 能救场的只有"方向反了"这一条。
    expect(momentum(s, -100, 0.99, 3, c)).toEqual([])
    expect(swipe(s, 100, 3, c)).toEqual(['forward'])
  })

  it('尾巴里那些安静事件不算新一划的本钱(上膛后 dx 从 0 起攒)', () => {
    const s = newSwipeWheelState()
    const c = clock()
    expect(swipe(s, -50, 6, c)).toEqual(['back'])
    expect(momentum(s, -50, 0.7, 12, c)).toEqual([])
    // 上膛了,但接着来 80 条 SWIPE_QUIET_PX 以内的碎事件(累计 -320px,过阈值)—— 不许出步。
    for (let i = 0; i < 80; i++) {
      expect(feedSwipeWheel(s, ev(-SWIPE_QUIET_PX, { now: c.next() }))).toBeNull()
    }
  })

  it('★ 一划中途顿一下会提前上膛 —— 这是已知误伤,由 gesture-zoom 的去重闸兜(见两处头注)', () => {
    const s = newSwipeWheelState()
    const c = clock()
    expect(swipe(s, -50, 6, c)).toEqual(['back'])
    expect(feedSwipeWheel(s, ev(-1, { now: c.next() }))).toBeNull() // 顿了一下 ⇒ ⓐ 上膛
    // 手指还在划,于是同一次物理横扫又攒够一次。这里**如实钉住"会出第二步"**:
    // 真正不让它翻两页的是 fireSwipeNav 那道 250ms 的闸(gesture-zoom.test.ts 里钉的),
    // 而这两次触发相隔只有 ~100ms。把这条写成"不出第二步"才是骗自己。
    expect(swipe(s, -50, 6, c)).toEqual(['back'])
    expect(c.at() - 1000).toBeLessThan(250)
  })
})
