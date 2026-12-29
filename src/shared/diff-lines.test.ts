// 红绿卡片算得对不对。
//
// 值钱的是**第一条**:往一段里插几行,不能把夹在中间那些没动的行报成删除。那是 2026-08-17
// 从界面上抓到的真实 bug(预览 6 红 9 绿、详情弹窗 3 绿,当面矛盾),而它不会崩、不会报错,
// 只会让人以为我删了他的代码 —— 所以只能靠测试守。

import { describe, it, expect } from 'vitest'
import { diffLines, type DiffRowT } from './diff-lines'

/** 把 rows 压成 `符号+正文` 的紧凑形状,断言里一眼能读出整张卡片。 */
const shape = (rows: readonly DiffRowT[]): string[] =>
  rows.map((r) => `${r.t === 'add' ? '+' : r.t === 'del' ? '-' : r.t === 'gap' ? '~' : ' '}${r.text}`)

describe('diffLines · 插入不该报成删除', () => {
  it('往 import 块里插三行:只有三行绿,中间那些原样是 ctx', () => {
    // 就是抓到 bug 的那个 hunk(emacs-keys.ts 的 import)。⚠️ 末行故意不同 —— 新的那处插入
    // 就在末尾,于是公共后缀一行都掐不掉,旧的块状算法在这里必然把整段判成"全删全加"。
    const before = [
      'import {',
      '  EMACS_KILL_ACTIONS,',
      '  EMACS_POINT_ACTIONS,',
      '  ISEARCH_ACTIONS,',
      '  isEmacsKillAction,',
      '  isEmacsPointAction,',
      '  isIsearchAction,'
    ].join('\n')
    const after = [
      'import {',
      '  EMACS_EDIT_ACTIONS,',
      '  EMACS_KILL_ACTIONS,',
      '  EMACS_POINT_ACTIONS,',
      '  ISEARCH_ACTIONS,',
      '  isEmacsEditAction,',
      '  isEmacsKillAction,',
      '  isEmacsPointAction,',
      '  isIsearchAction,',
      '  type EmacsEditAction,'
    ].join('\n')
    const h = diffLines(before, after)
    expect(h.added).toBe(3)
    expect(h.removed).toBe(0)
    expect(shape(h.rows)).toEqual([
      ' import {',
      '+  EMACS_EDIT_ACTIONS,',
      '   EMACS_KILL_ACTIONS,',
      '   EMACS_POINT_ACTIONS,',
      '   ISEARCH_ACTIONS,',
      '+  isEmacsEditAction,',
      '   isEmacsKillAction,',
      '   isEmacsPointAction,',
      '   isIsearchAction,',
      '+  type EmacsEditAction,'
    ])
  })

  it('纯删除:一行绿都不给', () => {
    const h = diffLines('a\nb\nc\nd', 'a\nd')
    expect([h.added, h.removed]).toEqual([0, 2])
    expect(shape(h.rows)).toEqual([' a', '-b', '-c', ' d'])
  })
})

describe('diffLines · 改动块的排布', () => {
  it('连续替换排成先减后加,不交错', () => {
    const h = diffLines('keep\nx1\nx2\ntail', 'keep\ny1\ny2\ntail')
    expect(shape(h.rows)).toEqual([' keep', '-x1', '-x2', '+y1', '+y2', ' tail'])
  })

  it('两处相隔很近的改动:中间的未变行原样保留(不折)', () => {
    const h = diffLines(['a', 'X', 'b', 'c', 'd', 'Y', 'e'].join('\n'), ['a', 'b', 'c', 'd', 'e'].join('\n'))
    expect([h.added, h.removed]).toEqual([0, 2])
    expect(shape(h.rows)).toEqual([' a', '-X', ' b', ' c', ' d', '-Y', ' e'])
  })

  it('上下文只留两行 —— 改动之外的远处不进卡片', () => {
    const a = ['1', '2', '3', '4', '5', 'old', '6', '7', '8', '9'].join('\n')
    const b = ['1', '2', '3', '4', '5', 'new', '6', '7', '8', '9'].join('\n')
    expect(shape(diffLines(a, b).rows)).toEqual([' 4', ' 5', '-old', '+new', ' 6', ' 7'])
  })
})

describe('diffLines · 中段折叠', () => {
  it('两处改动隔着一长串未变行时折成一条 gap', () => {
    const mid = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8']
    const h = diffLines(['head', 'A', ...mid, 'B', 'tail'].join('\n'), ['head', 'a', ...mid, 'b', 'tail'].join('\n'))
    expect(shape(h.rows)).toEqual([
      ' head',
      '-A',
      '+a',
      ' m1',
      ' m2',
      '~⋯ 4 行未变',
      ' m7',
      ' m8',
      '-B',
      '+b',
      ' tail'
    ])
    // gap 是排版,不进计数。
    expect([h.added, h.removed]).toEqual([2, 2])
  })

  it('恰好 6 行未变不折 —— 折了一行没省,还多一条省略号', () => {
    const mid = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']
    const h = diffLines(['A', ...mid, 'B'].join('\n'), ['a', ...mid, 'b'].join('\n'))
    expect(h.rows.some((r) => r.t === 'gap')).toBe(false)
    expect(h.rows).toHaveLength(2 + mid.length + 2)
  })
})

describe('diffLines · 边界', () => {
  it('Write 那种 before 为空:整份都是新增', () => {
    const h = diffLines('', 'a\nb\nc')
    expect([h.added, h.removed]).toEqual([3, 0])
    expect(h.rows.every((r) => r.t === 'add')).toBe(true)
  })

  it('两边一模一样:一行都不给', () => {
    expect(diffLines('a\nb', 'a\nb')).toEqual({ rows: [], added: 0, removed: 0 })
  })

  it('超过 DP 上限的巨型 hunk 退回块状替换,不卡死', () => {
    // 两侧各 700 行且**逐行都不同** ⇒ 前后缀裁不掉,49 万格 > 40 万上限。
    const a = Array.from({ length: 700 }, (_, i) => `old-${i}`).join('\n')
    const b = Array.from({ length: 700 }, (_, i) => `new-${i}`).join('\n')
    const h = diffLines(a, b)
    expect([h.added, h.removed]).toEqual([700, 700])
    expect(h.rows[0]).toEqual({ t: 'del', text: 'old-0' })
    expect(h.rows[700]).toEqual({ t: 'add', text: 'new-0' })
  })

  it('上限内的大 hunk 真的走了 DP —— 400×400 只认出一删一加', () => {
    // 首行删、末行加 ⇒ 前后缀一行都裁不掉,中段 400×400 = 16 万格,必须靠 DP 才能看出
    // 中间那 399 行是同一串(块状算法在这里会报 400 删 400 加)。
    const mid = Array.from({ length: 399 }, (_, i) => `l-${i}`)
    const h = diffLines(['X', ...mid].join('\n'), [...mid, 'Y'].join('\n'))
    expect([h.added, h.removed]).toEqual([1, 1])
    expect(h.rows.filter((r) => r.t === 'gap')).toEqual([{ t: 'gap', text: '⋯ 395 行未变' }])
  })
})
