// @vitest-environment jsdom
//
// 双指轻点的**分派**:手势的载荷是空的(见 gesture-zoom.ts 文件头),"点在哪块面板上"完全
// 由这一侧按最后一次指针位置撞出来。三种坏法都是安静的:
//   · 命中取错层 —— md 预览里嵌着图片预览时,缩放的是**外面**那块(整页跟着变大);
//   · 藏起来的面板参与命中 —— 那些 rect 全是 0,而 0 宽矩形在 (0,0) 上会算成命中 ⇒
//     指针还没动过时轻点,缩放的是一块**看不见**的面板(界面上什么都不动 = 像手势没生效);
//   · 注销没接上 —— 面板卸载后仍留在表里,轻点时对着一个脱离文档的元素切换。
//
// jsdom 的 `getBoundingClientRect()` 一律返回全 0,所以每块容器的矩形在这儿显式摆出来 ——
// 这正好是要测的输入,不是"桩掉了要测的东西"。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  registerTapZoom,
  pickTapZoom,
  tapZoomAt,
  installTapZoom,
  swipeHitsPreview,
  tapZoomWord,
  pointerNow,
  glog,
  gtrace,
  installSwipeNav,
  fireSwipeNav,
  SWIPE_DEDUP_MS,
  __setPointerForTest,
  __setGestureTraceForTest,
  __resetSwipeGateForTest,
  type TapZoomEntry
} from './gesture-zoom'

/** 摆一块容器:挂进文档(`contains` 要真的树才算得出来)+ 写死矩形。 */
function box(
  rect: { x: number; y: number; w: number; h: number },
  parent: HTMLElement = document.body
): HTMLElement {
  const el = document.createElement('div')
  parent.appendChild(el)
  el.getBoundingClientRect = (): DOMRect =>
    ({
      left: rect.x,
      top: rect.y,
      right: rect.x + rect.w,
      bottom: rect.y + rect.h,
      width: rect.w,
      height: rect.h,
      x: rect.x,
      y: rect.y
    }) as DOMRect
  return el
}

function entry(
  el: HTMLElement,
  label: string,
  log?: string[],
  kind: TapZoomEntry['kind'] = 'preview'
): TapZoomEntry {
  return {
    el,
    label,
    kind,
    // 记下**这一下的光标位置** —— 缩放要以它为不动点(zoom-focal.ts),而"手势的坐标是不是
    // 真的透到实现里了"只有把它记账才验得到:漏传的表现是放大之后视野跳到左上角。
    toggle: (pt) => {
      log?.push(`${label}@${pt ? `${pt.x},${pt.y}` : 'null'}`)
      return 1.5
    }
  }
}

beforeEach(() => {
  document.body.innerHTML = ''
  __setPointerForTest(null)
})

describe('pickTapZoom', () => {
  it('点在里面就命中', () => {
    const e = entry(box({ x: 10, y: 10, w: 100, h: 100 }), '预览')
    expect(pickTapZoom([e], { x: 50, y: 50 })).toBe(e)
  })

  it('左上角算命中、右下角那条边不算(半开区间,和相邻面板不重叠)', () => {
    const e = entry(box({ x: 10, y: 20, w: 100, h: 50 }), '预览')
    expect(pickTapZoom([e], { x: 10, y: 20 })).toBe(e)
    expect(pickTapZoom([e], { x: 110, y: 40 })).toBeNull()
    expect(pickTapZoom([e], { x: 50, y: 70 })).toBeNull()
  })

  it('套嵌时取**最深**那块 —— 而且外块又宽又矮、内块又高又窄时也不判反', () => {
    // 面积判据在这里会判反:外层 400×40=16000,内层 20×300=6000 —— 内层面积更小是巧合,
    // 反过来摆一组(外层窄高、内层宽矮)时面积就会挑到外层。用 contains 才和"深度"同义。
    const outer = box({ x: 0, y: 0, w: 400, h: 400 })
    const inner = box({ x: 100, y: 100, w: 20, h: 300 }, outer)
    const eo = entry(outer, '预览')
    const ei = entry(inner, '图片')
    expect(pickTapZoom([eo, ei], { x: 110, y: 200 })).toBe(ei)
    // 登记顺序反过来也一样(结果不能依赖 Set 的插入序)。
    expect(pickTapZoom([ei, eo], { x: 110, y: 200 })).toBe(ei)
    // 只落在外层那块里 → 外层。
    expect(pickTapZoom([eo, ei], { x: 10, y: 200 })).toBe(eo)
  })

  it('一块都没命中给 null(点在工具条 / 侧栏上)', () => {
    const e = entry(box({ x: 200, y: 200, w: 100, h: 100 }), '预览')
    expect(pickTapZoom([e], { x: 10, y: 10 })).toBeNull()
    expect(pickTapZoom([], { x: 10, y: 10 })).toBeNull()
  })

  it('0 尺寸的面板不参与 —— 藏起来的那些 rect 全是 0', () => {
    const hidden = entry(box({ x: 0, y: 0, w: 0, h: 0 }), '藏着的预览')
    // (0,0) 正是"指针还没动过"最容易撞上的点。
    expect(pickTapZoom([hidden], { x: 0, y: 0 })).toBeNull()
    const shown = entry(box({ x: 0, y: 0, w: 100, h: 100 }), '对话')
    expect(pickTapZoom([hidden, shown], { x: 5, y: 5 })).toBe(shown)
  })
})

describe('tapZoomAt', () => {
  it('命中就切换,并回报「哪块 / 切到几倍」', () => {
    const log: string[] = []
    const off = registerTapZoom(entry(box({ x: 0, y: 0, w: 100, h: 100 }), '对话', log))
    expect(tapZoomAt({ x: 50, y: 50 })).toEqual({ label: '对话', scale: 1.5 })
    expect(log).toEqual(['对话@50,50'])
    off()
  })

  it('指针还没动过(null)→ 什么都不做', () => {
    const log: string[] = []
    const off = registerTapZoom(entry(box({ x: 0, y: 0, w: 100, h: 100 }), '对话', log))
    expect(tapZoomAt(null)).toBeNull()
    expect(log).toEqual([])
    off()
  })

  it('注销之后不再命中 —— 卸载了的面板不能还被切换', () => {
    const log: string[] = []
    const el = box({ x: 0, y: 0, w: 100, h: 100 })
    const off = registerTapZoom(entry(el, '预览', log))
    expect(tapZoomAt({ x: 50, y: 50 })).not.toBeNull()
    off()
    expect(tapZoomAt({ x: 50, y: 50 })).toBeNull()
    expect(log).toEqual(['预览@50,50'])
  })
})

describe('installTapZoom', () => {
  // jsdom 没有 `PointerEvent` 构造器,而这条监听只读 clientX/clientY —— 用 MouseEvent 顶,
  // 类型名对不上但走的是同一条派发路径(冒泡到 window、capture 阶段能收到)。
  const movePointer = (x: number, y: number): void => {
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: x, clientY: y }))
  }

  it('记指针位置,手势来了按它分派', () => {
    const log: string[] = []
    const offReg = registerTapZoom(entry(box({ x: 0, y: 0, w: 200, h: 200 }), '对话', log))
    const sub = { fire: null as (() => void) | null }
    const onZoom = vi.fn()
    const stop = installTapZoom((cb) => {
      sub.fire = cb
      return () => {
        sub.fire = null
      }
    }, onZoom)

    // 手势之前指针没动过 → 不出声(而不是拿一个陈旧位置乱缩放)。
    sub.fire?.()
    expect(onZoom).toHaveBeenLastCalledWith(null)
    expect(log).toEqual([])

    movePointer(60, 70)
    expect(pointerNow()).toEqual({ x: 60, y: 70 })
    sub.fire?.()
    expect(onZoom).toHaveBeenLastCalledWith({ label: '对话', scale: 1.5 })
    expect(log).toEqual(['对话@60,70'])

    stop()
    offReg()
  })

  it('卸载后既退订 IPC、也不再记指针', () => {
    const sub = { fire: null as (() => void) | null }
    let unsubbed = false
    const stop = installTapZoom((cb) => {
      sub.fire = cb
      return () => {
        unsubbed = true
        sub.fire = null
      }
    })
    movePointer(1, 2)
    expect(pointerNow()).toEqual({ x: 1, y: 2 })
    stop()
    expect(unsubbed).toBe(true)
    expect(sub.fire).toBeNull()
    movePointer(9, 9)
    expect(pointerNow()).toEqual({ x: 1, y: 2 }) // 没再更新 = 监听真的摘了
  })
})

describe('swipeHitsPreview', () => {
  it('压在预览面板上才算 —— 对话上横扫一律不动', () => {
    const off1 = registerTapZoom(entry(box({ x: 0, y: 0, w: 100, h: 100 }), '预览', undefined, 'preview'))
    const off2 = registerTapZoom(entry(box({ x: 200, y: 0, w: 100, h: 100 }), '对话', undefined, 'chat'))
    expect(swipeHitsPreview({ x: 50, y: 50 })).toBe(true)
    expect(swipeHitsPreview({ x: 250, y: 50 })).toBe(false)
    off1()
    off2()
  })

  it('没命中任何面板 / 指针还没动过 → false', () => {
    const off = registerTapZoom(entry(box({ x: 0, y: 0, w: 100, h: 100 }), '预览'))
    expect(swipeHitsPreview({ x: 500, y: 500 })).toBe(false)
    expect(swipeHitsPreview(null)).toBe(false)
    off()
  })

  it('★ 命中判定不许**顺带把面板缩放了** —— 横扫只该问,不该动', () => {
    const log: string[] = []
    const off = registerTapZoom(entry(box({ x: 0, y: 0, w: 100, h: 100 }), '预览', log))
    expect(swipeHitsPreview({ x: 50, y: 50 })).toBe(true)
    expect(log).toEqual([])
    off()
  })
})

describe('命中判定按**绘制顺序**解决重叠(2026-09-10 真机 bug)', () => {
  /**
   * 铺满预览的样子:两块**兄弟**容器占同一片矩形 —— `.pane--preview.is-max` 是
   * `position:absolute; inset:0; z-index:100` 盖在对话上,而下面那块对话面板**照样占着满
   * 尺寸的矩形**(它不是 display:none)。谁都不 contains 谁,所以矩形判定分不出上下。
   */
  function overlapping(): { prev: TapZoomEntry; chat: TapZoomEntry; inPrev: HTMLElement } {
    const chatEl = box({ x: 0, y: 0, w: 1000, h: 800 })
    const prevEl = box({ x: 0, y: 0, w: 1000, h: 800 })
    // 预览容器里真的有个孩子 —— elementFromPoint 返回的是它,不是容器本身。
    const inPrev = box({ x: 100, y: 100, w: 200, h: 200 }, prevEl)
    return { prev: entry(prevEl, '预览'), chat: entry(chatEl, '对话', undefined, 'chat'), inPrev }
  }

  it('★ 盖在上面的那块赢 —— 而且和登记顺序无关(两种顺序都试)', () => {
    const a = overlapping()
    expect(pickTapZoom([a.chat, a.prev], { x: 200, y: 200 }, a.inPrev)?.label).toBe('预览')
    const b = overlapping()
    // 反过来登记。**这一条才是那个真机 bug**:改之前这里会给「对话」——
    // 也就是缩放了一块被盖住的面板,屏幕上什么都不动。
    expect(pickTapZoom([b.prev, b.chat], { x: 200, y: 200 }, b.inPrev)?.label).toBe('预览')
  })

  it('top 是 null(jsdom / 问不到)⇒ 退回矩形判定,不是一律不命中', () => {
    const { prev, chat } = overlapping()
    expect(pickTapZoom([chat, prev], { x: 200, y: 200 }, null)?.label).toBe('对话')
  })

  it('最上面那个元素不属于任何登记容器(浮层 / tooltip)⇒ 也退回矩形判定', () => {
    const { prev, chat } = overlapping()
    const floating = box({ x: 0, y: 0, w: 50, h: 50 })
    expect(pickTapZoom([chat, prev], { x: 200, y: 200 }, floating)?.label).toBe('对话')
  })

  it('绘制顺序赢了之后,**里面套着的**仍然优先(两道判据是叠加的,不是二选一)', () => {
    const outer = box({ x: 0, y: 0, w: 1000, h: 800 })
    const inner = box({ x: 100, y: 100, w: 300, h: 300 }, outer)
    const leaf = box({ x: 150, y: 150, w: 50, h: 50 }, inner)
    const picked = pickTapZoom([entry(outer, '外'), entry(inner, '内')], { x: 200, y: 200 }, leaf)
    expect(picked?.label).toBe('内')
  })

  it('横扫的命中判定走同一条路 —— 铺满时压在预览上算 preview', () => {
    const { prev, chat } = overlapping()
    const offs = [registerTapZoom(chat), registerTapZoom(prev)]
    __setPointerForTest({ x: 200, y: 200 })
    // jsdom 里 topAt 拿不到东西 ⇒ 退回矩形判定 ⇒ 命中的是先登记的「对话」⇒ 不该前进后退。
    // 这一条钉的是"两个入口共用一张表、共用一套判据",不是绘制顺序本身(那由上面几条钉)。
    expect(swipeHitsPreview({ x: 200, y: 200 })).toBe(false)
    offs.forEach((f) => f())
  })
})

describe('横扫的去重闸(两条路汇到一个出口)', () => {
  beforeEach(() => {
    __resetSwipeGateForTest()
  })

  it('装了才有人接;没人接时明确回 false', () => {
    expect(fireSwipeNav('back', 0)).toBe(false)
    const seen: string[] = []
    const off = installSwipeNav((nav) => seen.push(nav))
    expect(fireSwipeNav('back', 1000)).toBe(true)
    expect(seen).toEqual(['back'])
    off()
    expect(fireSwipeNav('back', 5000)).toBe(false)
  })

  it('★ `from`(扫的是哪块面板)原样交给接收方 —— 跳转环靠它取当前位置,不靠键盘焦点', () => {
    const got: Array<Element | null> = []
    const off = installSwipeNav((_nav, from) => got.push(from))
    const pane = document.createElement('div')
    expect(fireSwipeNav('forward', 1000, pane)).toBe(true)
    expect(fireSwipeNav('back', 2000)).toBe(true)
    expect(got).toEqual([pane, null])
    off()
  })

  it('★ 窗口内的第二下一律挡掉 —— 万一 NSEvent 和 wheel 两条都来,一次横扫不许翻两页', () => {
    const seen: string[] = []
    const off = installSwipeNav((nav) => seen.push(nav))
    expect(fireSwipeNav('back', 1000)).toBe(true)
    expect(fireSwipeNav('back', 1000 + SWIPE_DEDUP_MS - 1)).toBe(false)
    expect(fireSwipeNav('back', 1000 + SWIPE_DEDUP_MS)).toBe(true)
    expect(seen).toEqual(['back', 'back'])
    off()
  })

  it('★ 连着扫两下不许被吞 —— 300ms 后的第二下必须过(用户要的"一扫一步")', () => {
    const seen: string[] = []
    const off = installSwipeNav((nav) => seen.push(nav))
    expect(fireSwipeNav('back', 1000)).toBe(true)
    // 人连着扫两下大约隔 300–500ms。这道闸的**上界**由这一条钉住:2026-09-10 之前它是
    // 400ms,于是"连点后退"里的第二下永远进不来(用户报的「只能触发一次」有它一半的份)。
    expect(fireSwipeNav('back', 1300)).toBe(true)
    expect(seen).toEqual(['back', 'back'])
    off()
  })

  it('卸载时只摘自己那一份(后装的不该被先装的卸载函数摘掉)', () => {
    const a: string[] = []
    const b: string[] = []
    const offA = installSwipeNav((n) => a.push(n))
    const offB = installSwipeNav((n) => b.push(n))
    offA()
    expect(fireSwipeNav('forward', 9000)).toBe(true)
    expect(b).toEqual(['forward'])
    expect(a).toEqual([])
    offB()
  })
})

describe('诊断打点的两档(glog 常开 / gtrace 默认关)', () => {
  beforeEach(() => {
    __setGestureTraceForTest(null)
    localStorage.removeItem('selena.gestureTrace')
  })

  it('glog 常开 —— 一次手势一条,不该需要先开个开关', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    glog('hi')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0][0]).toMatch(/^\[gesture\] \+\d+ms hi$/)
    spy.mockRestore()
  })

  it('★ 关着的时候 thunk **压根不求值** —— 不然"关掉"是假的(见 gtrace 的注释:那里面读 scrollLeft)', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    let built = 0
    gtrace(() => {
      built++
      return 'x'
    })
    expect(built).toBe(0)
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('localStorage 里写了 1 才印(开关只在第一次问时读一遍)', () => {
    const spy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    localStorage.setItem('selena.gestureTrace', '1')
    gtrace(() => 'deep')
    expect(spy.mock.calls.map((c) => c[0])).toEqual([expect.stringContaining('deep')])
    spy.mockRestore()
  })
})

describe('tapZoomWord', () => {
  it('放大时报倍率 + 怎么还原;回到原大时另说一句', () => {
    expect(tapZoomWord('对话', 1.5)).toBe('对话放大到 150% —— 再轻点一下还原')
    expect(tapZoomWord('预览', 1)).toBe('预览回到原大')
  })

  it('捏合留下的零碎倍率(1.004 这种)读作"原大"', () => {
    expect(tapZoomWord('预览', 1.004)).toBe('预览回到原大')
  })
})
