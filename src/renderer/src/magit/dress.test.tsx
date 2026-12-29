import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Section, Span } from '../../../shared/magit/buffer'
import { View } from '../../../shared/magit/view'
import { badges, dress, graphMarks } from './dress'
import { Spans } from './spans'

const head = (h: Span[], more: Partial<Section> = {}): Section => ({ t: 'x', h, ...more })
const rowsOf = (...b: Section[]): View['rows'] => new View({ t: 'root', h: [], b }).rows
const text = (spans: Span[]): string => spans.map((s) => (typeof s === 'string' ? s : s[0])).join('')
/** 每个标记盖住的字。 */
const cover = (h: Span[], more?: Partial<Section>): Record<string, string[]> => {
  const [r] = rowsOf(head(h, more)), out: Record<string, string[]> = {}
  for (const m of dress(r).marks) (out[m.c] ??= []).push(r.text.slice(m.from, m.to))
  return out
}
const FILE = 'magit-diff-file-heading', COUNT = 'magit-section-child-count', HEAD = 'magit-section-heading'

describe('dress · 一行怎么打扮', () => {
  it('★ 只加类名,文字一个字都不动', () => {
    for (const h of [
      [['Recent commits', HEAD], [' (', COUNT], '12', [')', COUNT]],
      [['renamed    src/a/b.ts -> src/c.ts', FILE]],
      [['@@ -1,2 +1,3 @@ function x() {', 'magit-diff-hunk-heading']],
      [['origin/', 'magit-branch-remote'], ['main', 'magit-branch-local magit-branch-current'], ' msg']
    ] as Span[][]) {
      const [r] = rowsOf(head(h))
      expect(text(dress(r).spans)).toBe(r.text)
    }
  })

  it('文件标题:状态字 / 目录 / 文件名,改名的两头各拆各的', () => {
    expect(cover([['new file   src/a/b.ts', FILE]])).toEqual({ 'mg-st mg-st--new': ['new file'], 'mg-dir': ['src/a/'], 'mg-base': ['b.ts'] })
    expect(cover([['renamed    src/a.ts -> lib/b.ts', FILE]])).toEqual({ 'mg-st mg-st--renamed': ['renamed'], 'mg-dir': ['src/', ' -> ', 'lib/'], 'mg-base': ['a.ts', 'b.ts'] })
    expect(cover([['modified   a.ts', FILE]])).toEqual({ 'mg-st mg-st--modified': ['modified'], 'mg-base': ['a.ts'] })
  })

  it('条数并成一段,括号单独标出来', () => {
    const [r] = rowsOf(head([['Stashes', HEAD], [' (', COUNT], '3', [')', COUNT]]))
    const d = dress(r)
    expect(d.spans).toEqual([['Stashes', HEAD], ' ', ['(3)', COUNT]])
    expect(d.marks.map((m) => r.text.slice(m.from, m.to))).toEqual(['(', ')'])
    expect(d.c).toBe('h-title')
  })

  it('hunk 坐标:普通的和三方合并的', () => {
    expect(cover([['@@ -1,2 +1,3 @@ email a@@b', 'magit-diff-hunk-heading']])).toEqual({ 'mg-at': ['@@ -1,2 +1,3 @@'] })
    expect(cover([['@@@ -1,2 -1,2 +1,3 @@@ f', 'magit-diff-hunk-heading']])).toEqual({ 'mg-at': ['@@@ -1,2 -1,2 +1,3 @@@'] })
  })

  it('加减号:普通一列,三方合并两列,上下文没有', () => {
    const signs = (raw: string[], cmb?: boolean): string[] => rowsOf({ t: 'hunk', h: [], raw, ...(cmb ? { cmb } : {}) }).map((r) => dress(r).marks.map((m) => r.text.slice(m.from, m.to)).join())
    expect(signs(['+a', '-b', ' c', '\\ No newline'])).toEqual(['+', '-', '', ''])
    expect(signs([' +a', '- b', '  c'], true)).toEqual([' +', '- ', ''])
  })

  it('引用画成徽标,`Tag: v1 (7)` 里的条数不算;叫 7 的分支算', () => {
    expect(badges([['v1', 'magit-tag'], ' (', ['7', 'magit-branch-local'], ')'])).toEqual([['v1', 'magit-tag ref'], ' (', ['7', 'magit-branch-local'], ')'])
    expect(badges(['Head: ', ['7', 'magit-branch-local']])).toEqual(['Head: ', ['7', 'magit-branch-local ref']])
    expect(badges([['gone', 'magit-branch-warning'], ['@', 'magit-head']])).toEqual([['gone', 'magit-branch-warning'], ['@', 'magit-head']])
  })
})

describe('Spans · 标记套在 face 里面', () => {
  it('光标压在徽标中间时,徽标仍是一整块', () => {
    expect(renderToStaticMarkup(<Spans spans={[['main', 'magit-branch-local ref'], ' x']} marks={[{ from: 1, to: 2, c: 'mg-cur' }]} />))
      .toBe('<span class="f-magit-branch-local f-ref">m<span class="mg-cur">a</span>in</span><span> x</span>')
  })
})

/** 照 `git log --graph` 的样子搭一屏:`* 标题` 是提交,别的行是它底下的连线。 */
function log(lines: string[], color = false): View['rows'] {
  const secs: Section[] = [], face = color ? 'ansi-31' : 'magit-log-graph'
  for (const l of lines) {
    if (l.includes('*')) secs.push({ t: 'commit', v: String(secs.length), h: [['abc1234', 'magit-hash'], ' ', [`${l} `, face], 'msg'], nf: true, b: [] })
    else secs.at(-1)!.b!.push({ s: ['        ', [l, face]] })
  }
  return rowsOf(...secs)
}
const draw = (rows: View['rows']): string[][] => rows.map((_, n) => graphMarks(rows, n).map((m) => m.c.replace(/mg-g--|mg-g /g, '')))

describe('graphMarks · 历史图', () => {
  const FORK = ['*', '|\\', '| *', '|/', '*']

  it('git 没上色时不带泳道色;点只往有线的那边接', () => {
    expect(draw(log(FORK))).toEqual([['d is-down'], ['v', 'b'], ['v', 'd is-up is-down'], ['v', 'f'], ['d is-up']])
  })

  it('★ 上了色按列定:主干从头到尾一个色,分出去的归它自己那一列', () => {
    expect(draw(log(FORK, true))).toEqual([['d is-down mg-l0'], ['v mg-l0', 'b mg-l1'], ['v mg-l0', 'd is-up is-down mg-l1'], ['v mg-l0', 'f mg-l1'], ['d is-up mg-l0']])
  })

  it('斜线横穿竖线时一路是同一个色', () => {
    const rows = log(['| | *', '| |/', '|/|', '* |'], true)
    expect(draw(rows)[1].at(-1)).toBe('f mg-l2')
    expect(draw(rows)[2][1]).toBe('f mg-l2')
  })

  it('隔好几列并回去的横线(`|_|/`)跟着它那条线', () => {
    const rows = log(['| | | *', '| |_|/', '|/| |'], true)
    expect(draw(rows)[1]).toEqual(['v mg-l0', 'v mg-l1', 'u mg-l3', 'v mg-l2', 'f mg-l3'])
    expect(draw(rows)[2][1]).toBe('f mg-l3')
  })

  it('八爪鱼合并的 `*-.` 归最后拐下去的那条', () => {
    expect(draw(log(['*-.', '|\\ \\'], true))[0]).toEqual(['d is-down mg-l0', 'h mg-l2', 'e mg-l2'])
  })

  it('没有 face 的连线行照样画;标题里的竖线不算图', () => {
    const rows = rowsOf({ t: 'commit', v: 'a', h: [['abc1234', 'magit-hash'], ' ', ['* ', 'magit-log-graph'], 'a | b'], nf: true, b: [{ s: ['        | |'] }] })
    expect(graphMarks(rows, 0)).toHaveLength(1)
    expect(graphMarks(rows, 1).map((m) => [m.from, m.to])).toEqual([[8, 9], [10, 11]])
    expect(graphMarks(rowsOf({ t: 'commit', v: 'a', h: ['abc | x'] }), 0)).toEqual([])
  })
})
