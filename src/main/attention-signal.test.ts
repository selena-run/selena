// 守 attention-signal 的三件事:空项目不记、只留最近 10 分钟、按区间取。
//
// 这几条坏掉在界面上都看不出来 —— 采样器只会把某一分钟归错项目(或归不了),
// 到日结对账卡上才露出一个说不清哪来的数字。
import { afterEach, describe, expect, it } from 'vitest'
import { _resetInteractionsForTest, interactionsBetween, lastInteraction, noteInteraction } from './attention-signal'

// 固定的过去时刻(2020 年):不受真实时钟影响,也不会因为 T0 落在「未来」而被缺省的 until 截掉。
const T0 = 1_600_000_000_000
const MIN = 60_000

afterEach(() => _resetInteractionsForTest())

describe('noteInteraction', () => {
  it('空串 / 非字符串的项目 id 不记(没有归属的交互对采样器没意义)', () => {
    noteInteraction('', 'prompt', T0)
    noteInteraction(undefined, 'answer', T0)
    noteInteraction(null, 'typing', T0)
    noteInteraction(42, 'switch', T0)
    expect(lastInteraction()).toBeNull()
    expect(interactionsBetween(0, Number.MAX_SAFE_INTEGER)).toEqual([])
  })

  it('记下来的就是传进去的那一条', () => {
    noteInteraction('pA', 'typing', T0)
    expect(lastInteraction()).toEqual({ projectId: 'pA', kind: 'typing', at: T0 })
  })

  it('超过 10 分钟的旧记录在下一次写入时被裁掉,10 分钟以内的留着', () => {
    noteInteraction('old', 'prompt', T0)
    noteInteraction('edge', 'prompt', T0 + 1 * MIN)
    // 距 'old' 10 分钟零 1 毫秒、距 'edge' 恰好 9 分钟零 1 毫秒
    const now = T0 + 10 * MIN + 1
    noteInteraction('new', 'switch', now)
    const ids = interactionsBetween(0, Number.MAX_SAFE_INTEGER).map((e) => e.projectId)
    expect(ids).toEqual(['edge', 'new'])
  })

  it('恰好 10 分钟整的那条还留着(下界是闭区间)', () => {
    noteInteraction('a', 'prompt', T0)
    noteInteraction('b', 'prompt', T0 + 10 * MIN)
    expect(interactionsBetween(0, Number.MAX_SAFE_INTEGER).map((e) => e.projectId)).toEqual(['a', 'b'])
  })

  it('条数封顶 500:刷爆了只留最新的 500 条', () => {
    for (let i = 0; i < 520; i++) noteInteraction(`p${i}`, 'typing', T0 + i)
    const all = interactionsBetween(0, Number.MAX_SAFE_INTEGER)
    expect(all.length).toBeLessThanOrEqual(500)
    expect(all[all.length - 1].projectId).toBe('p519')
    expect(all.some((e) => e.projectId === 'p0')).toBe(false)
  })
})

describe('interactionsBetween', () => {
  it('两端闭区间,按时间先后返回,区间外的不要', () => {
    noteInteraction('a', 'prompt', T0)
    noteInteraction('b', 'answer', T0 + 1000)
    noteInteraction('c', 'typing', T0 + 2000)
    noteInteraction('d', 'switch', T0 + 3000)
    expect(interactionsBetween(T0 + 1000, T0 + 2000).map((e) => e.projectId)).toEqual(['b', 'c'])
    expect(interactionsBetween(T0 + 1001, T0 + 1999)).toEqual([])
    expect(interactionsBetween(T0 + 3000).map((e) => e.projectId)).toEqual(['d'])
  })

  it('缺省 until = 现在:未来时间戳的记录不算进来', () => {
    const now = Date.now()
    noteInteraction('past', 'prompt', now - 1000)
    noteInteraction('future', 'prompt', now + 60_000)
    expect(interactionsBetween(now - 5000).map((e) => e.projectId)).toEqual(['past'])
  })

  it('lastInteraction 是最后写入的那条,不限项目', () => {
    noteInteraction('a', 'prompt', T0)
    noteInteraction('b', 'typing', T0 + 1)
    expect(lastInteraction()?.projectId).toBe('b')
  })
})
