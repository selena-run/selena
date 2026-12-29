// @vitest-environment jsdom
//
// 右滑返回。这里守的是**三件会让手势变讨厌的事**,每一件都对着一种真会犯的错:
//  ① 上下滚的时候不许把内容拽歪(方向判定);
//  ② 横向能滚的东西(她回话里的表格、工具卡里的长命令)上右滑该滚它自己,不该返回;
//  ③ 慢慢拖和快甩都得算 —— 只看位移会让快甩失效,只看速度会让慢拖失效。
//
// jsdom 没有真 TouchEvent 的手感,但**事件序列**能造:这里造的就是"落下 → 移动 → 松手"。

import { describe, it, expect, vi } from 'vitest'
import { decideSwipe, inHorizontalScroller, wireSwipeBack } from './swipe'

describe('松手时算不算要返回', () => {
  it('慢慢拖够远算', () => {
    expect(decideSwipe(90, 900).back).toBe(true)
  })

  // ★ 只看位移的话这一下会被吞掉 —— 而"快甩一下"正是熟手最常用的姿势。
  it('快甩:位移不够但够快也算', () => {
    expect(decideSwipe(50, 100).back).toBe(true)
  })

  it('又短又慢不算(那多半是手抖)', () => {
    expect(decideSwipe(50, 900).back).toBe(false)
    expect(decideSwipe(20, 40).back).toBe(false)
  })

  it('往左划一律不算', () => {
    expect(decideSwipe(-120, 300).back).toBe(false)
  })
})

describe('横向能滚的东西优先', () => {
  it('起手落在已经往左滚过的容器里 ⇒ 不接这一段', () => {
    document.body.innerHTML = '<div id="host"><div id="tbl"><span id="cell">x</span></div></div>'
    const host = document.getElementById('host')!
    const tbl = document.getElementById('tbl')!
    Object.defineProperty(tbl, 'scrollLeft', { value: 30, configurable: true })
    expect(inHorizontalScroller(document.getElementById('cell'), host)).toBe(true)
  })

  // ★ 还在最左边的表格上右滑没有别的含义 —— 那时该当返回手势,
  //   不然一屏宽表格等于把整块区域的手势禁掉了。
  it('还在最左边 ⇒ 照常当返回手势', () => {
    document.body.innerHTML = '<div id="host"><div id="tbl"><span id="cell">x</span></div></div>'
    expect(inHorizontalScroller(document.getElementById('cell'), document.getElementById('host')!)).toBe(false)
  })
})

/** 造一串触摸事件。jsdom 里 `TouchEvent` 不全,拿 Event + 自己挂 touches 就够。 */
function touch(el: HTMLElement, type: string, x: number, y: number, ts: number): void {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>
  const list = [{ clientX: x, clientY: y }]
  e['touches'] = type === 'touchend' ? [] : list
  e['changedTouches'] = list
  Object.defineProperty(e, 'timeStamp', { value: ts })
  el.dispatchEvent(e)
}

describe('接到返回上', () => {
  const setup = (): { host: HTMLElement; pane: HTMLElement; onBack: () => void; calls: number[] } => {
    document.body.innerHTML = '<div id="host"><div id="pane">内容</div></div>'
    const host = document.getElementById('host') as HTMLElement
    const pane = document.getElementById('pane') as HTMLElement
    const calls: number[] = []
    return { host, pane, onBack: () => calls.push(1), calls }
  }

  it('横划够远 ⇒ 回调(而且先滑出去再返回)', async () => {
    vi.useFakeTimers()
    const { host, pane, onBack, calls } = setup()
    wireSwipeBack(host, () => pane, () => true, onBack)
    touch(pane, 'touchstart', 20, 400, 0)
    touch(pane, 'touchmove', 60, 402, 60)
    expect(pane.style.transform).toContain('translateX')
    touch(pane, 'touchend', 140, 404, 300)
    expect(calls).toHaveLength(0) // 还没回 —— 先让它滑出去
    vi.advanceTimersByTime(200)
    expect(calls).toHaveLength(1)
    expect(pane.style.transform).toBe('')
    vi.useRealTimers()
  })

  // ★ 这条守的是"上下滚时不许把内容拽歪":判成竖的之后整段作废。
  it('竖着滚 ⇒ 不动内容、不返回', () => {
    const { host, pane, onBack, calls } = setup()
    wireSwipeBack(host, () => pane, () => true, onBack)
    touch(pane, 'touchstart', 20, 400, 0)
    touch(pane, 'touchmove', 24, 340, 60)
    touch(pane, 'touchmove', 26, 200, 120)
    expect(pane.style.transform).toBe('')
    touch(pane, 'touchend', 26, 200, 200)
    expect(calls).toHaveLength(0)
  })

  // ★ 没有上一层时整段不接 —— 在列表页右滑不该有任何动静(更不该悄悄触发返回)。
  it('没有上一层 ⇒ 一点都不跟手', () => {
    const { host, pane, onBack, calls } = setup()
    wireSwipeBack(host, () => pane, () => false, onBack)
    touch(pane, 'touchstart', 20, 400, 0)
    touch(pane, 'touchmove', 120, 402, 80)
    expect(pane.style.transform).toBe('')
    touch(pane, 'touchend', 120, 402, 120)
    expect(calls).toHaveLength(0)
  })

  it('划一点点就松手 ⇒ 弹回去,不返回', () => {
    const { host, pane, onBack, calls } = setup()
    wireSwipeBack(host, () => pane, () => true, onBack)
    touch(pane, 'touchstart', 20, 400, 0)
    touch(pane, 'touchmove', 45, 401, 400)
    touch(pane, 'touchend', 48, 401, 900)
    expect(calls).toHaveLength(0)
    expect(pane.style.transform).toBe('') // 归位
  })

  it('摘掉之后手势失效', () => {
    const { host, pane, onBack, calls } = setup()
    wireSwipeBack(host, () => pane, () => true, onBack)()
    touch(pane, 'touchstart', 20, 400, 0)
    touch(pane, 'touchmove', 60, 402, 60)
    touch(pane, 'touchend', 140, 404, 300)
    expect(calls).toHaveLength(0)
    expect(pane.style.transform).toBe('')
  })
})
