// mark 与它的历史。
//
// 「真 Emacs」几个字后面跟的结果都是 29.3 跑出来的(`emacs -Q --batch`,transient-mark-mode 开着),
// 不是照文档推的。

import { describe, expect, it } from 'vitest'
import {
  MARK_RING_MAX,
  moveMarks,
  noMarks,
  pressSetMark,
  pushMark,
  shiftPos,
  spliceOf,
  swapMark,
  type Marks
} from './mark-ring'
import { NO_ARG, type Arg } from './prefix-arg'

const BARE: Arg = { n: 4, given: true, bare: true }
const num = (n: number): Arg => ({ n, given: true, bare: false })

/** 依次在这几处设 mark(最后一个是当前的)。 */
const at = (...ps: number[]): Marks<number> => ps.reduce((m, p) => pushMark(m, p), noMarks<number>())

describe('⌃⎵', () => {
  it('第一次:在这儿设一个,开始选', () => {
    expect(pressSetMark(noMarks<number>(), 3, NO_ARG, false).marks).toEqual({ mark: 3, active: true, ring: [] })
  })

  it('走开过再按:在新位置重设,原来那个进历史,照样选着', () => {
    const one = pressSetMark(noMarks<number>(), 3, NO_ARG, false).marks
    expect(pressSetMark(one, 7, NO_ARG, false).marks).toEqual({ mark: 7, active: true, ring: [3] })
  })

  it('标记本来就在光标这儿:只是重新选上,历史里不多一条一样的(真 Emacs 的 push-mark-command)', () => {
    const idle = { mark: 7, active: false, ring: [2] }
    expect(pressSetMark(idle, 7, NO_ARG, false).marks).toEqual({ ...idle, active: true })
    const chat = { mark: { row: 'd', offset: 3 }, active: false, ring: [] }
    expect(pressSetMark(chat, { row: 'd', offset: 3 }, NO_ARG, false).marks.ring).toEqual([])
  })

  it('原地连按:标记留着、不选了;再按又接着选(真 Emacs:Mark deactivated / activated)', () => {
    const one = pressSetMark(noMarks<number>(), 3, NO_ARG, false).marks
    const two = pressSetMark(one, 3, NO_ARG, true)
    expect(two.marks).toEqual({ mark: 3, active: false, ring: [] })
    expect(two.say).not.toBe('')
    expect(pressSetMark(two.marks, 3, NO_ARG, true).marks.active).toBe(true)
  })
})

describe('⌃U ⌃⎵', () => {
  /** 连着弹,返回每次落在哪儿。 */
  function pops(m: Marks<number>, from: number, times: number): number[] {
    const out: number[] = []
    for (let i = 0; i < times; i++) {
      const s = pressSetMark(m, from, BARE, i > 0)
      from = s.jump ?? from
      m = s.marks
      out.push(from)
    }
    return out
  }

  it('依次往回跳,跳完一圈再来(真 Emacs:标记 0 2 5、光标 8 → 5 2 0 5)', () => {
    expect(pops(at(0, 2, 5), 8, 4)).toEqual([5, 2, 0, 5])
  })

  it('跳过去之后没有在选', () => {
    const m = pressSetMark(noMarks<number>(), 3, NO_ARG, false).marks
    expect(pressSetMark(m, 9, BARE, false).marks.active).toBe(false)
  })

  it('没设过:不动,说一声', () => {
    const s = pressSetMark(noMarks<number>(), 3, BARE, false)
    expect(s.jump).toBeNull()
    expect(s.say).not.toBe('')
  })

  it('已经在上一个标记上:说一声(光标看不出动过),环照样转', () => {
    const s = pressSetMark(at(1, 4), 4, BARE, false)
    expect(s.say).not.toBe('')
    expect(s.marks.mark).toBe(1)
  })

  it('⌃U ⌃U ⌃⎵ 不是跳,是老老实实设一个;带别的数字都是跳', () => {
    expect(pressSetMark(at(1), 9, { n: 16, given: true, bare: true }, false)).toEqual({
      marks: { mark: 9, active: true, ring: [1] },
      jump: null,
      say: ''
    })
    expect(pressSetMark(at(1), 9, num(3), false).jump).toBe(1)
  })
})

describe('⌃X ⌃X', () => {
  it('对调,失活了的也重新选上', () => {
    const s = swapMark(at(2), 6, NO_ARG)
    expect(s.jump).toBe(2)
    expect(s.marks).toEqual({ mark: 6, active: true, ring: [] })
  })

  it('带了参数:只对调,不选', () => {
    expect(swapMark(at(2), 6, BARE).marks.active).toBe(false)
  })

  it('没设过:说一声', () => {
    expect(swapMark(noMarks<number>(), 6, NO_ARG)).toMatchObject({ jump: null })
    expect(swapMark(noMarks<number>(), 6, NO_ARG).say).not.toBe('')
  })
})

it(`历史最多 ${MARK_RING_MAX} 个,最早的先丢`, () => {
  const m = at(...Array.from({ length: 30 }, (_, i) => i))
  expect(m.mark).toBe(29)
  expect(m.ring).toEqual(Array.from({ length: 16 }, (_, i) => 28 - i))
})

describe('正文改了,位置跟着走', () => {
  it('改在前面就挪,改在后面不动', () => {
    expect(shiftPos(10, { from: 2, to: 2, size: 3 })).toBe(13)
    expect(shiftPos(10, { from: 2, to: 5, size: 0 })).toBe(7)
    expect(shiftPos(10, { from: 12, to: 14, size: 0 })).toBe(10)
  })

  it('被删进去的停在删掉那处', () => {
    expect(shiftPos(10, { from: 8, to: 12, size: 0 })).toBe(8)
  })

  it('选中一段直接打字盖掉:选区尾上的标记停在新字的前面(真 Emacs:⌃X h q 之后 ⌃U ⌃⎵ 停在 q 前)', () => {
    expect(shiftPos(12, { from: 0, to: 12, size: 1 })).toBe(0)
    expect(shiftPos(13, { from: 0, to: 12, size: 1 })).toBe(2)
  })

  it('就在它那儿插字:留在字的前面(粘完 ⌃X ⌃X 才选得中那段)', () => {
    expect(shiftPos(10, { from: 10, to: 10, size: 4 })).toBe(10)
  })

  it('改大小写不算动过', () => {
    expect(shiftPos(10, { from: 8, to: 12, size: 4 })).toBe(10)
  })

  it('当前的和历史里的一起挪', () => {
    expect(moveMarks(at(1, 5, 9), (p) => p + 100)).toEqual({ mark: 109, active: false, ring: [105, 101] })
  })
})

describe('spliceOf:只知道前后两个样子,推出改了哪一段', () => {
  it('插、删、换', () => {
    expect(spliceOf('abcd', 'abXYcd', 4)).toEqual({ from: 2, to: 2, size: 2 })
    expect(spliceOf('abcd', 'ad', 1)).toEqual({ from: 1, to: 3, size: 0 })
    expect(spliceOf('abcd', 'aXd', 2)).toEqual({ from: 1, to: 3, size: 1 })
  })

  // 光看文字,`aaa` → `aaaa` 分不出插的是哪一个 a;光标说得出。
  it('一串一样的字里改:认光标停在哪儿', () => {
    expect(spliceOf('aaa', 'aaaa', 1)).toEqual({ from: 0, to: 0, size: 1 })
    expect(spliceOf('aaa', 'aaaa', 4)).toEqual({ from: 3, to: 3, size: 1 })
    expect(spliceOf('aaa', 'aa', 0)).toEqual({ from: 0, to: 1, size: 0 })
  })
})
