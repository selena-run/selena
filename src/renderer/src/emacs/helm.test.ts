// helm 那一层的**纯函数**。组件那半在 renderer/helm.tsx,靠 e2e 探针守。
//
// 这里钉的四件事,每一条都对应一个"没有界面痕迹"的坑:压平时折起来的源必须真的不在线上、
// ⌃O 两头绕回、有标记时高亮那条不额外算进去、动作键不许重名。

import { describe, expect, it } from 'vitest'
import {
  actionEnabled,
  actionOffReason,
  assertSource,
  entryKey,
  flattenGroups,
  indexOfOwn,
  lineInSource,
  nextGroupStart,
  nextMarked,
  nextSourceStart,
  picksFor,
  wholePicksFor,
  type HelmGroup,
  type HelmSource
} from './helm'

/** 一个只有名字的假源。候选就是字符串本身。 */
function src(id: string, extra: Partial<HelmSource<string>> = {}): HelmSource<string> {
  return {
    id,
    title: id,
    candidates: () => [],
    render: (t) => ({ main: t }),
    keyOf: (t) => t,
    actions: [{ key: 'o', label: '打开', run: () => {} }],
    ...extra
  } as HelmSource<string>
}

function group(id: string, items: string[], folded = false): HelmGroup {
  return { source: src(id) as unknown as HelmSource<unknown>, items, folded }
}

describe('flattenGroups', () => {
  it('按源的顺序连成一条线,身份带上源 id', () => {
    const e = flattenGroups([group('file', ['a', 'b']), group('cmd', ['x'])])
    expect(e.map((x) => x.key)).toEqual([entryKey('file', 'a'), entryKey('file', 'b'), entryKey('cmd', 'x')])
    expect(e.map((x) => x.si)).toEqual([0, 0, 1])
  })

  it('折起来的源贡献 0 条 —— 折叠不是"画小一点",是"不在这条线上"', () => {
    const e = flattenGroups([group('tool', ['t1', 't2'], true), group('file', ['a'])])
    expect(e).toHaveLength(1)
    expect(e[0].si).toBe(1)
  })

  it('两个源里的同名候选不会撞身份', () => {
    const e = flattenGroups([group('file', ['README.md']), group('recent', ['README.md'])])
    expect(new Set(e.map((x) => x.key)).size).toBe(2)
  })
})

describe('nextSourceStart', () => {
  const e = flattenGroups([group('a', ['a1', 'a2']), group('b', ['b1']), group('c', ['c1', 'c2'])])

  it('跳到下一个源的第一条', () => {
    expect(nextSourceStart(e, 0, 1)).toBe(2) // a1 → b1
    expect(nextSourceStart(e, 2, 1)).toBe(3) // b1 → c1
  })

  it('往回跳的是上一个源的**第一条** —— 不然按两下回不到原地', () => {
    expect(nextSourceStart(e, 3, -1)).toBe(2)
    expect(nextSourceStart(e, 2, -1)).toBe(0)
  })

  it('★ 两头绕回(准绳 source-wrap)', () => {
    expect(nextSourceStart(e, 4, 1)).toBe(0)
    expect(nextSourceStart(e, 1, -1)).toBe(3)
  })

  it('只有一个源时回到它的第一条;空源跳过', () => {
    expect(nextSourceStart(flattenGroups([group('a', ['a1', 'a2'])]), 1, 1)).toBe(0)
    const gap = flattenGroups([group('a', ['a1']), group('空', []), group('c', ['c1'])])
    expect(nextSourceStart(gap, 0, 1)).toBe(1)
    expect(nextSourceStart(gap, 1, 1)).toBe(0)
  })

  it('一条候选都没有时不炸', () => {
    expect(nextSourceStart([], 0, 1)).toBe(0)
  })
})

describe('nextGroupStart(helm-ag 的 ← / →)', () => {
  // 按「:」前面那段分组:a 两条、b 三条、c 一条
  const e = flattenGroups([group('ag', ['a:1', 'a:2', 'b:1', 'b:2', 'b:3', 'c:1'])])
  const by = (t: unknown): string => String(t).split(':')[0]

  it('往后是下一段第一条,往回是上一段**第一条**(不是最后一条)', () => {
    expect(nextGroupStart(e, 1, 1, by)).toBe(2)
    expect(nextGroupStart(e, 5, -1, by)).toBe(2)
    expect(nextGroupStart(e, 4, -1, by)).toBe(0)
  })
  it('到头原地不动', () => {
    expect(nextGroupStart(e, 5, 1, by)).toBe(5)
    expect(nextGroupStart(e, 1, -1, by)).toBe(1)
  })
  it('不越出自己那个源', () => {
    const two = flattenGroups([group('ag', ['a:1']), group('x', ['b:1'])])
    expect(nextGroupStart(two, 0, 1, by)).toBe(0)
  })
})

describe('nextMarked / lineInSource / indexOfOwn', () => {
  const e = flattenGroups([group('a', ['a1', 'a2']), group('b', ['b1', 'b2'])])
  it('只停在标记过的上面,没有就不动', () => {
    const m = new Set([entryKey('a', 'a1'), entryKey('b', 'b2')])
    expect(nextMarked(e, m, 0, 1)).toBe(3)
    expect(nextMarked(e, m, 3, -1)).toBe(0)
    expect(nextMarked(e, m, 3, 1)).toBe(3)
  })
  it('L 数的是**本源内**第几条', () => {
    expect([0, 1, 2, 3].map((i) => lineInSource(e, i))).toEqual([1, 2, 1, 2])
    expect(lineInSource([], 0)).toBe(0)
  })
  it('按源内身份找,找不到给 -1', () => {
    expect(indexOfOwn(e, 'b1')).toBe(2)
    expect(indexOfOwn(e, 'b')).toBe(-1)
  })
})

describe('wholePicksFor', () => {
  const e = flattenGroups([group('ag', ['a', 'b', 'c']), group('other', ['x'])])

  it('★ 没标记 = 高亮所在的整个源,不串到别的源', () => {
    expect(wholePicksFor(e, new Set(), 1).map((x) => x.item)).toEqual(['a', 'b', 'c'])
  })

  it('有标记就只认标记', () => {
    expect(wholePicksFor(e, new Set([entryKey('ag', 'c')]), 0).map((x) => x.item)).toEqual(['c'])
  })

  it('一条候选都没有时给空数组', () => {
    expect(wholePicksFor([], new Set(), 0)).toEqual([])
  })
})

describe('picksFor', () => {
  const e = flattenGroups([group('file', ['a', 'b', 'c'])])
  const k = (s: string): string => entryKey('file', s)

  it('没标记 = 高亮那条', () => {
    expect(picksFor(e, new Set(), 1).map((x) => x.item)).toEqual(['b'])
  })

  it('有标记就**只**认标记,高亮那条不额外算进去', () => {
    // 高亮停在 'b'(没标),标了 a 和 c ⇒ 执行的就是两条,不是三条。
    expect(picksFor(e, new Set([k('a'), k('c')]), 1).map((x) => x.item)).toEqual(['a', 'c'])
  })

  it('顺序恒按列表顺序,不按标记的先后', () => {
    expect(picksFor(e, new Set([k('c'), k('a')]), 0).map((x) => x.item)).toEqual(['a', 'c'])
  })

  it('标记的那几条被筛没了 ⇒ 退回高亮那条,不给空数组(回车不能静默无反应)', () => {
    expect(picksFor(e, new Set([entryKey('file', '不在这一轮里')]), 2).map((x) => x.item)).toEqual(['c'])
  })

  it('一条候选都没有时给空数组', () => {
    expect(picksFor([], new Set(), 0)).toEqual([])
  })
})

describe('actionEnabled', () => {
  const bulkOk = { key: 'o', label: '打开', run: () => {} }
  const single = { key: 'g', label: '在改动列表里定位', bulk: false, run: () => {} }

  it('默认可批量 —— 批量是常态不是特例', () => {
    expect(actionEnabled(bulkOk, 3)).toBe(true)
  })

  it('bulk:false 的只在一条时成立', () => {
    expect(actionEnabled(single, 1)).toBe(true)
    expect(actionEnabled(single, 2)).toBe(false)
  })

  it('画灰要给得出理由', () => {
    expect(actionOffReason(single, 3)).toContain('标了 3 条')
    expect(actionOffReason(single, 1)).toBe('')
  })
})

describe('assertSource', () => {
  it('没有动作的源不合法 —— 它的回车会没反应', () => {
    expect(() => assertSource(src('x', { actions: [] }) as never)).toThrow(/没有动作/)
  })

  it('动作 id 重名不合法 —— 菜单里两条会串成一条', () => {
    expect(() =>
      assertSource(
        src('x', {
          actions: [
            { key: 'o', label: '打开', run: () => {} },
            { key: 'o', label: '在旁边打开', run: () => {} }
          ]
        }) as never
      )
    ).toThrow(/重复/)
  })

  it('正常的源不抛', () => {
    expect(() => assertSource(src('x') as never)).not.toThrow()
  })
})
