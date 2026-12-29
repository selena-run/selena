import { describe, it, expect } from 'vitest'
import { fitRows } from './butler-fit'

/**
 * 「今天」节按剩余空间定行数。最要紧的一条不是"算得对",是**代回去还是同一个数** ——
 * 那是这套东西不会每帧翻来覆去的全部理由(见 butler-fit.ts 的文件头)。
 */
describe('fitRows', () => {
  const base = { avail: 800, rowH: 25, total: 13, min: 5 }

  it('面板还空着一大截 ⇒ 把行补满(用户截图里的那一幕)', () => {
    // 5 行时自然高 400 ⇒ 除去这 5 行,别的东西占 275;800 里还能再放 (800-275)/25 = 21 行 → 封到 13。
    expect(fitRows({ ...base, natural: 400, shown: 5 })).toBe(13)
  })

  it('刚好装得下几行就给几行,不多给一行把面板顶爆', () => {
    // other = 500 - 5×25 = 375;(800-375)/25 = 17 → total 13 封顶
    expect(fitRows({ ...base, natural: 500, shown: 5, total: 30 })).toBe(17)
  })

  it('别的节把地方吃光 ⇒ 收回保底 5 行(那时看板区自己滚)', () => {
    // other = 900 - 5×25 = 775,已经超过上限了 ⇒ fits 为负
    expect(fitRows({ ...base, natural: 900, shown: 5 })).toBe(5)
  })

  it('总数不到保底行数时,下限就是总数(不会返回一个比 total 还大的行数)', () => {
    expect(fitRows({ ...base, natural: 900, shown: 2, total: 2 })).toBe(2)
  })

  it('代回自己的解仍得同一个数 —— 这就是不振荡的证明', () => {
    const other = 275
    let shown = 5
    for (let i = 0; i < 5; i++) {
      const next = fitRows({ ...base, natural: other + shown * base.rowH, shown })
      if (i > 0) expect(next).toBe(shown) // 第二轮起必须已经停住
      shown = next
    }
    expect(shown).toBe(13)
  })

  it('量不出来(行高 0 / 上限 NaN / 还没渲染)一律退回老行为:5 行', () => {
    expect(fitRows({ ...base, natural: 400, shown: 5, rowH: 0 })).toBe(5)
    expect(fitRows({ ...base, natural: 400, shown: 5, avail: Number.NaN })).toBe(5)
    expect(fitRows({ ...base, natural: Number.NaN, shown: 0 })).toBe(5)
    expect(fitRows({ ...base, natural: 400, shown: 5, avail: 0 })).toBe(5)
  })
})
