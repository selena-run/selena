import { describe, it, expect } from 'vitest'
import { GIT_VIRTUALIZE_MIN, gitScrollToIndex, gitWindow, identityPre } from './git-rows'

// windowFor/scrollToIndex 本身的算术已经在 virtual-rows.test.ts 里钉死了 —— 这里只验证
// git-rows.ts 新加的那层薄封装(恒等前缀和 + 拼接调用)没有接错参数、算出的数对不对。

describe('identityPre', () => {
  it('每一行 1 个单位,前缀和是恒等数组', () => {
    expect(identityPre(0)).toEqual([0])
    expect(identityPre(3)).toEqual([0, 1, 2, 3])
    expect(identityPre(5)).toEqual([0, 1, 2, 3, 4, 5])
  })
})

describe('gitWindow', () => {
  const H = 24

  it('总高度 = 行数 * 行高', () => {
    const win = gitWindow(1000, H, 0, 600, -1)
    expect(win.total).toBe(1000 * H)
  })

  it('垫片 + 窗口 = 总高度(任意 scrollTop 都成立)', () => {
    for (const top of [0, H * 3.5, H * 500, H * 999]) {
      const win = gitWindow(1000, H, top, 600, -1)
      const mounted = (win.to - win.from) * H
      expect(win.padTop + mounted + win.padBottom).toBe(win.total)
    }
  })

  it('滚到中间时只挂视口附近那一小段,不是全部', () => {
    const win = gitWindow(1000, H, H * 500, 600, -1)
    expect(win.to - win.from).toBeLessThan(60)
    expect(win.from).toBeGreaterThan(0)
    expect(win.to).toBeLessThan(1000)
  })

  it('keep 在窗口外时把窗口撑大以包住它(游标/选中行必须挂载)', () => {
    const win = gitWindow(1000, H, 0, 600, 900)
    expect(win.from).toBeLessThanOrEqual(900)
    expect(win.to).toBeGreaterThan(900)
  })

  it('空表给全零窗口', () => {
    expect(gitWindow(0, H, 0, 600, -1)).toEqual({ from: 0, to: 0, padTop: 0, padBottom: 0, total: 0 })
  })
})

describe('gitScrollToIndex', () => {
  const H = 24

  it('目标行已经在视野内 —— 不用滚', () => {
    expect(gitScrollToIndex(1000, H, 0, 600, 5)).toBeNull()
  })

  it('目标行在视野下方 —— 滚到刚好露出它(带 margin)', () => {
    const next = gitScrollToIndex(1000, H, 0, 600, 100)
    expect(next).toBeGreaterThan(0)
  })

  it('顶部夹紧到 0', () => {
    expect(gitScrollToIndex(1000, H, 500, 600, 0)).toBe(0)
  })
})

describe('GIT_VIRTUALIZE_MIN', () => {
  it('是一个正数阈值(常规改动数不到这个量级不启用虚拟滚动)', () => {
    expect(GIT_VIRTUALIZE_MIN).toBeGreaterThan(0)
  })
})
