// 撤销环纯逻辑的闸——环怎么长、撤销/重做怎么走。DOM 相关的那一半(谁是当前字段的环、
// 从 DOM 上读检查点)在 undo-ring.test.ts 里,这里只量数据结构本身。

import { describe, expect, it } from 'vitest'
import { emptyUndoRing, landed, pushUndo, redoStep, undoStep, type UndoSnapshot } from './undo-ring'

function snap(value: string, at = 0): UndoSnapshot {
  return { value, selectionStart: at, selectionEnd: at }
}

describe('pushUndo —— 记检查点', () => {
  it('一条一条摞,恒是「改之前」那份', () => {
    let r = emptyUndoRing()
    r = pushUndo(r, snap('a'))
    r = pushUndo(r, snap('ab'))
    expect(r.past.map((s) => s.value)).toEqual(['a', 'ab'])
  })

  // ★ 分叉之后旧的「重做」对不上此刻的内容了——留着只会撤/重做到一个不连贯的中间态。
  it('★ 记一个新检查点会清空 future(分叉之后旧的重做作废)', () => {
    let r = emptyUndoRing()
    r = pushUndo(r, snap('a'))
    const u = undoStep(r, snap('ab'))!
    r = u.ring
    expect(r.future.length).toBe(1)
    r = pushUndo(r, snap('ac')) // 分叉:没有重做回 'ab',而是又改了一次
    expect(r.future).toEqual([])
  })

  it('超过深度上限:最早的那条被挤掉', () => {
    let r = emptyUndoRing()
    for (let i = 0; i < 205; i++) r = pushUndo(r, snap(`v${i}`))
    expect(r.past.length).toBe(200)
    expect(r.past[0].value).toBe('v5') // 前 5 条(v0..v4)被挤掉了
    expect(r.past[r.past.length - 1].value).toBe('v204')
  })

  it('总字数也封顶(200 万字):超了从最旧的丢', () => {
    let r = emptyUndoRing()
    for (let i = 0; i < 6; i++) r = pushUndo(r, snap(String(i).repeat(500_000)))
    expect(r.past.map((s) => s.value[0])).toEqual(['2', '3', '4', '5'])
  })

  it('单条就超限:只留最新那一条,还撤得动一步', () => {
    let r = emptyUndoRing()
    r = pushUndo(r, snap('a'))
    r = pushUndo(r, snap('x'.repeat(2_000_001)))
    expect(r.past.length).toBe(1)
    expect(undoStep(r, snap(''))!.snapshot.value.length).toBe(2_000_001)
  })
})

describe('undoStep / redoStep', () => {
  it('撤销一步:拿到 past 最后一条,current 被推进 future', () => {
    let r = emptyUndoRing()
    r = pushUndo(r, snap('原文'))
    const result = undoStep(r, snap('改过的文'))
    expect(result).not.toBeNull()
    expect(result!.snapshot.value).toBe('原文')
    expect(result!.ring.past).toEqual([])
    expect(result!.ring.future.map((s) => s.value)).toEqual(['改过的文'])
  })

  it('past 空:没什么可撤,给 null', () => {
    expect(undoStep(emptyUndoRing(), snap('x'))).toBeNull()
  })

  // ★ redo 和 undo 完全对称——这是这个环唯一的正确性依据:来回撤销/重做必须能
  //   一路走回原来的每一个中间态,不能在某一步"多退一格"或"少退一格"。
  it('★ undo 再 redo,能走回原来那个改过的状态', () => {
    let r = emptyUndoRing()
    r = pushUndo(r, snap('原文', 0))
    const u = undoStep(r, snap('改过的文', 4))!
    r = u.ring
    expect(u.snapshot).toEqual(snap('原文', 0))
    const rd = redoStep(r, u.snapshot)!
    expect(rd.snapshot).toEqual(snap('改过的文', 4))
  })

  it('future 空:没什么可重做,给 null', () => {
    expect(redoStep(emptyUndoRing(), snap('x'))).toBeNull()
  })

  it('连续撤两步,再连续重做两步,值和光标都对得上', () => {
    let r = emptyUndoRing()
    r = pushUndo(r, snap('a', 0))
    r = pushUndo(r, snap('ab', 1))
    // 此刻真实状态是 'abc',光标在 3
    let cur = snap('abc', 3)
    const u1 = undoStep(r, cur)!
    r = u1.ring
    cur = u1.snapshot
    expect(cur).toEqual(snap('ab', 1))
    const u2 = undoStep(r, cur)!
    r = u2.ring
    cur = u2.snapshot
    expect(cur).toEqual(snap('a', 0))
    const rd1 = redoStep(r, cur)!
    r = rd1.ring
    cur = rd1.snapshot
    expect(cur).toEqual(snap('ab', 1))
    const rd2 = redoStep(r, cur)!
    expect(rd2.snapshot).toEqual(snap('abc', 3))
  })

  it('★ 改完停在哪儿记下过:撤完、重做完光标都在改动那儿,和按之前待在哪儿无关', () => {
    let r = landed(pushUndo(emptyUndoRing(), snap('ab', 1)), snap('aXb', 2))
    for (let round = 0; round < 2; round++) {
      const u = undoStep(r, snap('aXb', 0))!
      expect(u.snapshot).toEqual(snap('ab', 1))
      const rd = redoStep(u.ring, snap('ab', 0))!
      expect(rd.snapshot).toEqual(snap('aXb', 2))
      r = rd.ring
    }
  })
})
