import { describe, expect, it } from 'vitest'
import { TAB_TINTS, fillTints, pickTint } from './tab-tint'

const T = (projectId: string, tint?: number, title: string | null = null) =>
  tint === undefined ? { projectId, title } : { projectId, title, tint }

/** 一张一张往末尾加(新建标签那条路),返回最终的色序。 */
function grow(n: number, projectId = 'p'): number[] {
  let tabs: { projectId: string; tint?: number }[] = []
  for (let i = 0; i < n; i++) tabs = fillTints([...tabs, T(projectId)])
  return tabs.map((t) => t.tint as number)
}

describe('pickTint', () => {
  it('挑用得最少的那一色,并列取最小的', () => {
    expect(pickTint([])).toBe(0)
    expect(pickTint([0, 1, 1, 2])).toBe(3)
    expect(pickTint([0, 0, 1, 1, 2, 2, 3, 3, 4])).toBe(4)
  })

  it('并列时避开左邻;只剩左邻那一个最少的就还是它', () => {
    expect(pickTint([0, 1, 2, 3, 4], 0)).toBe(1)
    expect(pickTint([0, 1, 2, 3, 4], 3)).toBe(0)
    expect(pickTint([1, 2, 3, 4], 0)).toBe(0) // 0 是唯一最少的:就算是左邻也只能是它
  })

  it('越界/非整数的不算占色', () => {
    expect(pickTint([7, -1, 1.5, NaN])).toBe(0)
  })
})

describe('fillTints', () => {
  it('★ 同项目 ≤5 张一张张新建:互不相同', () => {
    for (let n = 1; n <= TAB_TINTS; n++) expect(new Set(grow(n)).size).toBe(n)
  })

  it('★ 超过 5 张才重复,而且任何一张都不和左邻同色', () => {
    const seq = grow(23)
    for (let i = 1; i < seq.length; i++) expect(seq[i]).not.toBe(seq[i - 1])
    // 每一色的用量差不超过 1(一直挑最少的那一色)
    const count = new Array(TAB_TINTS).fill(0)
    for (const c of seq) count[c]++
    expect(Math.max(...count) - Math.min(...count)).toBeLessThanOrEqual(1)
  })

  it('★ 已有的颜色一个不碰:改名、重排之后再过一遍,颜色跟着标签走', () => {
    const tabs = fillTints([T('p', undefined, '同步报错'), T('p', undefined, '周报'), T('p', undefined, '迁移方案')])
    const renamed = tabs.map((t, i) => (i === 0 ? { ...t, title: '迁移方案' } : t))
    const reordered = [renamed[2], renamed[0], renamed[1]]
    const again = fillTints(reordered)
    expect(again).toBe(reordered) // 没有要补的 ⇒ 同一个数组(不白触发渲染)
    expect(again.map((t) => t.tint)).toEqual([tabs[2].tint, tabs[0].tint, tabs[1].tint])
  })

  it('★ 只在同项目内去重:别的项目占了什么不影响', () => {
    const tabs = fillTints([T('a', 0), T('a', 1), T('b', 0), T('b', 1), T('b', 2), T('a')])
    expect(tabs[5].tint).toBe(2) // a 里只占了 0、1;b 占的 2 不算
    const other = fillTints([T('b', 0), T('b', 1), T('b', 2), T('a')])
    expect(other[3].tint).toBe(0) // a 里一张都没有 ⇒ 从 0 起,不管 b
  })

  it('关掉一张再新建:补的是空出来的那一色', () => {
    const tabs = fillTints([T('p'), T('p'), T('p'), T('p')]) // 0 1 2 3
    const closed = tabs.filter((t) => t.tint !== 1)
    const next = fillTints([...closed, T('p')])
    expect(next.at(-1)?.tint).toBe(1)
  })

  it('老存档(整批都没这个字段)按顺序迁移,同项目夹着别的项目也照样按同项目算左邻', () => {
    const tabs = fillTints([T('a'), T('b'), T('a'), T('b'), T('a')])
    expect(tabs.map((t) => t.tint)).toEqual([0, 0, 1, 1, 2])
  })

  it('越界的(色数变少之后的旧值)当缺席重分', () => {
    const tabs = fillTints([T('p', 0), T('p', 9)])
    expect(tabs[1].tint).toBe(1)
  })

  it('混着补:中间缺的那张参考的是它前后已有的全部同项目标签', () => {
    // 手机存根认领进来、或者谁漏了分配:后面那几张已经有色,它们照样算"已占"
    const tabs = fillTints([T('p', 0), T('p'), T('p', 1), T('p', 2)])
    expect(tabs[1].tint).toBe(3)
  })
})
