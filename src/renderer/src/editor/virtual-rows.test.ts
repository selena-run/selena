import { describe, it, expect } from 'vitest'
import { indexAtUnit, scrollToIndex, windowFor } from './virtual-rows'

// 虚拟滚动的算术:错了不会抛,只会"滚动条长度不对""光标跑到窗口外""滚到底最后一行被垫片
// 盖住半截" —— 全是那种看着像玄学、其实差一个 1 的东西。所以这一份钉的是**数**。

const H = 20

/** n 行的前缀和,每行 1 个单位,第 `tall` 行占 2 个。 */
function pre2(n: number, tall = -1): number[] {
  const out = [0]
  for (let i = 0; i < n; i++) out.push(out[i] + (i === tall ? 2 : 1))
  return out
}

describe('indexAtUnit', () => {
  const pre = pre2(5) // [0,1,2,3,4,5]

  it('落在某一行内部时给那一行', () => {
    expect(indexAtUnit(pre, 0)).toBe(0)
    expect(indexAtUnit(pre, 0.9)).toBe(0)
    expect(indexAtUnit(pre, 2.5)).toBe(2)
  })

  // ★ 行 i 覆盖 [pre[i], pre[i+1]) —— 左闭右开。写成 `>=` 的话边界值会算成上一行,
  //   一行的偏差,表现是滚到底时最后一行被垫片盖掉半截。
  it('★ 正好落在边界上时算**下**一行', () => {
    expect(indexAtUnit(pre, 1)).toBe(1)
    expect(indexAtUnit(pre, 3)).toBe(3)
  })

  it('超出末尾时收在最后一行,不越界', () => {
    expect(indexAtUnit(pre, 99)).toBe(4)
  })

  it('占两格的行:中间那一格也算它', () => {
    const p = pre2(3, 1) // [0,1,3,4]
    expect(indexAtUnit(p, 1)).toBe(1)
    expect(indexAtUnit(p, 2)).toBe(1) // 仍在那一行里
    expect(indexAtUnit(p, 3)).toBe(2)
  })
})

describe('windowFor', () => {
  it('只挂看得见的那一窗,上下垫片把总高补齐', () => {
    const pre = pre2(100)
    const w = windowFor(pre, H, 200, 200, 0) // 第 10..20 行
    expect([w.from, w.to]).toEqual([10, 21])
    expect(w.padTop).toBe(200)
    expect(w.total).toBe(2000)
    // 不变式:垫片 + 窗口 = 总高。歪了就是滚动条长度不对。
    expect(w.padTop + (pre[w.to] - pre[w.from]) * H + w.padBottom).toBe(w.total)
  })

  it('★ 垫片 + 窗口 = 总高,对**任意** scrollTop 都成立(含高的一行混在里面)', () => {
    const pre = pre2(60, 17)
    for (const top of [0, 1, 19, 20, 21, 333, 900, 1e6]) {
      const w = windowFor(pre, H, top, 240)
      expect(w.padTop + (pre[w.to] - pre[w.from]) * H + w.padBottom, `scrollTop=${top}`).toBe(w.total)
      expect(w.padTop).toBeGreaterThanOrEqual(0)
      expect(w.padBottom).toBeGreaterThanOrEqual(0)
    }
  })

  it('overscan 上下各多挂几行(滚动是异步的,不多挂会闪空白)', () => {
    const pre = pre2(100)
    const a = windowFor(pre, H, 400, 200, 0)
    const b = windowFor(pre, H, 400, 200, 3)
    expect(b.from).toBe(a.from - 3)
    expect(b.to).toBe(a.to + 3)
  })

  // ★ 光标那一行必须挂着 —— `aria-activedescendant` 指向一个不存在的 id 时,读屏会当成
  //   "没有当前项",而这是一块纯键盘界面,可访问名全靠它。
  it('★ keep 那一行不在窗口里时,把窗口撑到包住它', () => {
    const pre = pre2(200)
    const w = windowFor(pre, H, 0, 200, 3, 150)
    expect(w.from).toBeLessThanOrEqual(150)
    expect(w.to).toBeGreaterThan(150)
    expect(w.padTop + (pre[w.to] - pre[w.from]) * H + w.padBottom).toBe(w.total)
  })

  it('空表不炸', () => {
    const w = windowFor(pre2(0), H, 0, 200)
    expect([w.from, w.to, w.total]).toEqual([0, 0, 0])
  })
})

describe('scrollToIndex', () => {
  const pre = pre2(100)

  it('已经在视野里(且离边缘够远)就不动', () => {
    expect(scrollToIndex(pre, H, 200, 400, 15)).toBeNull()
  })

  it('在上方:滚到它上面留出边距', () => {
    expect(scrollToIndex(pre, H, 400, 200, 15)).toBe(15 * H - 3 * H)
  })

  it('在下方:滚到它下面留出边距', () => {
    // 第 40 行的底是 41*20=820,加 3 行边距 880,减去视口 200 → 680
    expect(scrollToIndex(pre, H, 0, 200, 40)).toBe(680)
  })

  it('顶部不给负数', () => {
    expect(scrollToIndex(pre, H, 100, 200, 1)).toBe(0)
  })

  // ★ 不夹上限的话会把 scrollTop 设成浏览器达不到的值,下一帧它自己弹回来 ——
  //   表现是"按 ↓ 到底部时画面抖一下"。
  it('★ 底部夹在 total - viewport,不超出', () => {
    const max = 100 * H - 200
    expect(scrollToIndex(pre, H, 0, 200, 99)).toBe(max)
  })

  it('越界的下标一律不动', () => {
    expect(scrollToIndex(pre, H, 0, 200, -1)).toBeNull()
    expect(scrollToIndex(pre, H, 0, 200, 100)).toBeNull()
  })
})
