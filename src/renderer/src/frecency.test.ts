// renderer/frecency.ts 的闸。
//
// 这个模块的失效方式都是**静默**的 —— 表照样在长,面板照样能开,只是那一档永远空 /
// 永远是同一条 / 里面的路径点了打不开。所以这里盯的是四件事:LRU 真的去重、1 小时窗口
// 的两个边界(含未来时间戳)、两张表归并时同一路径取新的那次、以及绝对路径进不了表。

import { describe, expect, it } from 'vitest'
import {
  coerceRecentFileTable,
  coerceRecentFiles,
  emptyRecentFiles,
  freshWithin,
  mergedRecent,
  noteFile,
  noteInTable,
  noteUsed,
  OPENED_MAX,
  pathsOf,
  WRITTEN_MAX,
  type RecentFile
} from './frecency'

const T = 1_700_000_000_000
/** 「n 分钟前」写成时间戳,省得每条断言都在算减法。 */
const ago = (min: number): number => T - min * 60_000

describe('noteUsed(LRU)', () => {
  it('把刚用过的顶到最前', () => {
    expect(noteUsed(['b', 'c'], 'a', 5)).toEqual(['a', 'b', 'c'])
  })
  it('去重 —— 连按五次同一条,别把榜占满', () => {
    let list: string[] = ['b', 'c']
    for (let i = 0; i < 5; i++) list = noteUsed(list, 'a', 5)
    expect(list).toEqual(['a', 'b', 'c'])
  })
  it('超长截断', () => {
    expect(noteUsed(['b', 'c', 'd'], 'a', 2)).toEqual(['a', 'b'])
  })
  it('不改原数组(调用方要拿它去 setState)', () => {
    const orig = ['b', 'c']
    noteUsed(orig, 'a', 5)
    expect(orig).toEqual(['b', 'c'])
  })
})

describe('noteFile', () => {
  it('同一个文件再打开一次,时间戳换成新的那次', () => {
    const list = noteFile([{ path: 'a.ts', at: ago(90) }], 'a.ts', T, 5)
    expect(list).toEqual([{ path: 'a.ts', at: T }])
  })
  it('按项目分格 —— A 项目的记录不进 B 项目', () => {
    let table = noteInTable({}, 'pA', 'src/App.tsx', T, OPENED_MAX)
    table = noteInTable(table, 'pB', 'src/main.ts', T, OPENED_MAX)
    expect(pathsOf(table.pA)).toEqual(['src/App.tsx'])
    expect(pathsOf(table.pB)).toEqual(['src/main.ts'])
  })
})

describe('freshWithin(1 小时滑动窗口)', () => {
  const list: RecentFile[] = [
    { path: 'new.md', at: ago(5) },
    { path: 'edge.md', at: ago(59) },
    { path: 'old.md', at: ago(61) }
  ]
  it('窗口内的留下,窗口外的走开', () => {
    expect(pathsOf(freshWithin(list, T))).toEqual(['new.md', 'edge.md'])
  })
  it('刚好一小时算过期(闭区间在近的一侧)', () => {
    expect(freshWithin([{ path: 'x', at: ago(60) }], T)).toEqual([])
    expect(freshWithin([{ path: 'x', at: ago(60) + 1 }], T)).toHaveLength(1)
  })
  it('时钟微偏的未来时间戳当「刚刚」,偏出一整窗的当坏数据丢掉', () => {
    expect(freshWithin([{ path: 'x', at: T + 1000 }], T)).toHaveLength(1)
    expect(freshWithin([{ path: 'x', at: T + 2 * 3600_000 }], T)).toEqual([])
  })
  it('不读时钟 —— now 是入参,所以单测不跟时间赛跑', () => {
    // 同一份数据,把 now 往后拨两小时,整档就空了。
    expect(freshWithin(list, T + 2 * 3600_000)).toEqual([])
  })
})

describe('mergedRecent(「最近碰过什么」的单子:helm-mini 那一档 + 两处加权)', () => {
  it('两张表按时间归并,最近的在最前', () => {
    const got = mergedRecent(
      {
        written: { p: [{ path: 'plan.md', at: ago(3) }] },
        opened: { p: [{ path: 'App.tsx', at: ago(1) }, { path: 'styles.css', at: ago(20) }] }
      },
      'p',
      10
    )
    expect(pathsOf(got)).toEqual(['App.tsx', 'plan.md', 'styles.css'])
  })
  it('同一路径两表都有时只出一行,取时间新的那条', () => {
    const got = mergedRecent(
      {
        written: { p: [{ path: 'plan.md', at: ago(30) }] },
        opened: { p: [{ path: 'plan.md', at: ago(2) }] }
      },
      'p',
      10
    )
    expect(got).toEqual([{ path: 'plan.md', at: ago(2) }])
  })
  it('★ **不**套 1 小时窗口 —— 那道闸门只属于「新文件」那一档,不是这份数据的有效期', () => {
    // 她两小时前写的那份方案,在排序加权上不该和一个从没碰过的文件一样重。
    const got = mergedRecent({ written: { p: [{ path: 'old.md', at: ago(120) }] }, opened: {} }, 'p', 10)
    expect(pathsOf(got)).toEqual(['old.md'])
  })
  it('limit 截断', () => {
    const opened = Array.from({ length: 9 }, (_, i) => ({ path: `f${i}.ts`, at: ago(i + 1) }))
    expect(mergedRecent({ written: {}, opened: { p: opened } }, 'p', 6)).toHaveLength(6)
  })
  it('没这个项目的记录 → 空,不炸', () => {
    expect(mergedRecent(emptyRecentFiles(), 'nope', 6)).toEqual([])
  })
})

describe('coerce(存档是不可信输入)', () => {
  it('正常数据原样过,顺序不动', () => {
    const raw = { p: [{ path: 'b.ts', at: 2 }, { path: 'a.ts', at: 1 }] }
    expect(coerceRecentFileTable(raw, 10)).toEqual(raw)
  })
  it('绝对路径丢掉 —— 留着它就是面板里一条点了打不开的行', () => {
    const raw = { p: [{ path: '/home/x/selena/src/App.tsx', at: 1 }, { path: 'src/App.tsx', at: 2 }] }
    expect(pathsOf(coerceRecentFileTable(raw, 10).p)).toEqual(['src/App.tsx'])
  })
  it('形状不对的条目逐条跳过,不整表作废', () => {
    const raw = { p: [null, 3, { path: 'a.ts' }, { at: 1 }, { path: '', at: 1 }, { path: 'ok.ts', at: 1 }] }
    expect(pathsOf(coerceRecentFileTable(raw, 10).p)).toEqual(['ok.ts'])
  })
  it('NaN / Infinity 的时间戳不要(它们会让排序整体乱掉)', () => {
    const raw = { p: [{ path: 'a.ts', at: NaN }, { path: 'b.ts', at: Infinity }, { path: 'c.ts', at: 1 }] }
    expect(pathsOf(coerceRecentFileTable(raw, 10).p)).toEqual(['c.ts'])
  })
  it('重复路径只留第一条(它就是最近的那条)', () => {
    const raw = { p: [{ path: 'a.ts', at: 2 }, { path: 'a.ts', at: 1 }] }
    expect(coerceRecentFileTable(raw, 10).p).toEqual([{ path: 'a.ts', at: 2 }])
  })
  it('超长截断', () => {
    const v = Array.from({ length: 80 }, (_, i) => ({ path: `f${i}.ts`, at: i }))
    expect(coerceRecentFileTable({ p: v }, 50).p).toHaveLength(50)
  })
  it('空项目格不落进结果(免得存档里堆一串空数组)', () => {
    expect(coerceRecentFileTable({ p: [], q: [{ path: 'a.ts', at: 1 }] }, 10)).toEqual({
      q: [{ path: 'a.ts', at: 1 }]
    })
  })
  it('不是对象 / 是数组 / 缺字段 → 空表', () => {
    expect(coerceRecentFileTable(null, 10)).toEqual({})
    expect(coerceRecentFileTable([1, 2], 10)).toEqual({})
    expect(coerceRecentFileTable('x', 10)).toEqual({})
    expect(coerceRecentFiles(undefined)).toEqual({ opened: {}, written: {} })
    expect(coerceRecentFiles({ opened: 'nope' })).toEqual({ opened: {}, written: {} })
  })
  it('两张表各按自己的上限截断', () => {
    const v = Array.from({ length: 80 }, (_, i) => ({ path: `f${i}.ts`, at: i }))
    const got = coerceRecentFiles({ opened: { p: v }, written: { p: v } })
    expect(got.opened.p).toHaveLength(OPENED_MAX)
    expect(got.written.p).toHaveLength(WRITTEN_MAX)
  })
})
