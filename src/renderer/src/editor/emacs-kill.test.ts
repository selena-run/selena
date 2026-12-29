// @vitest-environment jsdom
//
// HANDOFF(设计文档 #1):`killFrom` 原先把
// `kill-word` 和 `backward-kill-word` 落进同一个分支,统一调 `killWordRange`(只往后找)——
// Monaco 里按 ⌥⌫ 删的其实是光标后面那个词,效果和 ⌥D 一样。
//
// 这里只钉「往哪个方向剪」:拿假的 editor/model 撑起来,不需要真的 Monaco 实例。
// 词界本身在 ../emacs/word.test.ts,真 Monaco 上的行为在 ./emacs-keys.test.ts。

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { killFrom } from './emacs-kill'
import { resetKillRing, ringSnapshot } from '../kill-ring'

interface FakeRange {
  startLineNumber: number
  startColumn: number
  endLineNumber: number
  endColumn: number
}

/** 单行假编辑器:够用来验证"剪的是哪一段范围",不追求跨行/多次编辑的真实性。 */
function fakeEditor(line: string, column: number): { editor: unknown; lastEdit: () => FakeRange | undefined } {
  let recorded: FakeRange | undefined
  const model = {
    getLineContent: (n: number) => (n === 1 ? line : ''),
    getLineMaxColumn: (n: number) => (n === 1 ? line.length + 1 : 1),
    getLineCount: () => 1,
    getValueInRange: (r: FakeRange) => line.slice(r.startColumn - 1, r.endColumn - 1),
    getOffsetAt: (p: { column: number }) => p.column - 1,
    getPositionAt: (o: number) => ({ lineNumber: 1, column: o + 1 }),
    getVersionId: () => 1
  }
  const pos = { lineNumber: 1, column }
  const editor = {
    getModel: () => model,
    getPosition: () => pos,
    getSelections: () => [{ isEmpty: () => true, getPosition: () => pos, positionLineNumber: 1, positionColumn: column }],
    executeEdits: (_source: string, edits: Array<{ range: FakeRange; text: string }>) => {
      recorded = edits[0]?.range
      return true
    }
  }
  return { editor, lastEdit: () => recorded }
}

beforeEach(() => {
  resetKillRing()
  ;(window as unknown as { api: unknown }).api = {
    clipboard: { writeText: vi.fn(), readText: vi.fn(async () => '') }
  }
})

describe('killFrom 的方向分支(HANDOFF #1)', () => {
  it('★ backward-kill-word 剪的是光标前面那个词("world"),不是后面', () => {
    // "hello world",光标停在行尾:1-based column 12(= 0-based 11)。
    const { editor, lastEdit } = fakeEditor('hello world', 12)
    killFrom(editor as Parameters<typeof killFrom>[0], 'backward-kill-word')
    expect(ringSnapshot().entries[0]).toBe('world')
    expect(lastEdit()).toEqual({ startLineNumber: 1, startColumn: 7, endLineNumber: 1, endColumn: 12 })
  })

  it('对照组:kill-word 在同一句话里剪的是光标后面那个词("hello"),方向相反', () => {
    // 光标停在行首:1-based column 1(= 0-based 0)。
    const { editor, lastEdit } = fakeEditor('hello world', 1)
    killFrom(editor as Parameters<typeof killFrom>[0], 'kill-word')
    expect(ringSnapshot().entries[0]).toBe('hello')
    expect(lastEdit()).toEqual({ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 6 })
  })

  it('光标在词中间按 backward-kill-word:只吃到词首那一截,和 kill-word 不是同一个结果', () => {
    // "hello world",光标停在 "wo|rld" 中间:1-based column 9(= 0-based 8)。
    const { editor } = fakeEditor('hello world', 9)
    killFrom(editor as Parameters<typeof killFrom>[0], 'backward-kill-word')
    expect(ringSnapshot().entries[0]).toBe('wo')
  })
})
