// @vitest-environment jsdom
//
// 按行 swoop 的四个纯函数,和「没有光标的地方」少做的那几样。滚动、焦点、高亮只有真浏览器验得到,
// 归 e2e/swoop-text-probe.mjs。

import { describe, expect, it, vi } from 'vitest'
import type { HelmSession } from './helm'
import type { TextRow } from './text-swoop'

const noteLocalCommand = vi.fn()
;(window as unknown as { api: unknown }).api = { platform: 'darwin', shortcuts: { noteLocalCommand } }

const openHelm = vi.hoisted(() => vi.fn())
vi.mock('./helm', async (real) => ({ ...(await real<typeof import('./helm')>()), openHelm }))

const { openTextSwoop, rowAt, seedOf, spanOf, textRows } = await import('./text-swoop')
const { swoopHits } = await import('./swoop')
const { setMacroRecording } = await import('./emacs-keys')
const { currentMessage } = await import('./echo')

const LINES = ['import x', '', '  foo(a, b) // 说明', '\tbar', '   ']

describe('textRows', () => {
  it('空行不进单子,行号仍是原文的,缩进记着', () => {
    expect(textRows(LINES)).toEqual([
      { i: 0, text: 'import x', indent: 0 },
      { i: 2, text: 'foo(a, b) // 说明', indent: 2 },
      { i: 3, text: 'bar', indent: 1 }
    ])
  })
})

describe('spanOf', () => {
  const row = textRows(LINES)[1]
  it('列号是原文那一行里的(加回了缩进)', () => {
    const at = spanOf(row, 'b')
    expect(LINES[at.line].slice(at.col, at.col + at.len)).toBe('b')
    expect(at.col).toBe(9)
  })
  it('空查询串 ⇒ 整行(不含缩进)', () => {
    expect(spanOf(row, '')).toEqual({ line: 2, col: 2, len: row.text.length })
  })
})

describe('seedOf', () => {
  it('光标处的词;紧贴词尾也算', () => {
    expect(seedOf(LINES, 2, 3, '')).toBe('foo')
    expect(seedOf(LINES, 3, 4, '')).toBe('bar')
    expect(seedOf(LINES, 1, 0, '')).toBe('')
  })
  it('没有光标的地方(文档预览)不猜,只认选中的', () => {
    expect(seedOf(LINES, 2, null, '')).toBe('')
    expect(seedOf(LINES, 2, null, 'foo')).toBe('foo')
  })
  it('选中一行以内的一段 ⇒ 按字面搜得回那一行', () => {
    const q = seedOf(LINES, 2, 2, 'foo(a, b)')
    const rows = [...textRows(LINES), { i: 9, text: 'b) foo(a,', indent: 0 }]
    expect(swoopHits(rows, q).map((r) => r.i)).toEqual([2])
  })
  it('选中跨行的一段不拿来搜,退回光标处的词', () => {
    expect(seedOf(LINES, 0, 0, 'import x\n\n')).toBe('import')
  })
})

describe('rowAt', () => {
  const rows = textRows(LINES)
  it('光标在空行上 ⇒ 后面最近的一行;后面没有 ⇒ 最后一行', () => {
    expect(rowAt(rows, 1)?.i).toBe(2)
    expect(rowAt(rows, 4)?.i).toBe(3)
    expect(rowAt([], 0)).toBeUndefined()
  })
})

describe('录宏', () => {
  /** 开一块,搜 `foo`,跳到第三行。 */
  function land(col: number | null): string | undefined {
    openTextSwoop({
      title: () => '',
      placeholder: '',
      begin: () => ({ lines: LINES, line: 0, col, selected: '' }),
      preview: () => {},
      land: () => {},
      cancel: () => {},
      jumps: false,
      unnumbered: col === null
    })
    const src = (openHelm.mock.calls.at(-1)![0] as HelmSession).sources[0]
    const [row] = src.candidates('foo') as TextRow[]
    const { meta } = src.render(row, 'foo')
    setMacroRecording(true)
    src.actions[0].run([row])
    setMacroRecording(false)
    return meta
  }

  it('有光标的(编辑器、草稿纸)照录,行末标行号', () => {
    expect(land(0)).toBe('3')
    expect(noteLocalCommand).toHaveBeenCalled()
  })

  it('没有光标的(文档预览)当场说录不进去,也不标行号', () => {
    noteLocalCommand.mockClear()
    expect(land(null)).toBeUndefined()
    expect(noteLocalCommand).not.toHaveBeenCalled()
    expect(currentMessage()).toContain('录不进宏')
  })
})
