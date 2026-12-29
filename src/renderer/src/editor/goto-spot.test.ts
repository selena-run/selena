import { describe, expect, it } from 'vitest'
import { addSpot, parseLineSpec, stepSpot } from './goto-spot'

describe('行号怎么念', () => {
  it.each([
    ['120', { line: 120, column: 1 }],
    [' 120 ', { line: 120, column: 1 }],
    ['120:8', { line: 120, column: 8 }],
    ['120,8', { line: 120, column: 8 }],
    // 中文输入法开着打出来的全角冒号、逗号。用转义写:直接写在这儿一眼分不出它和半角的。
    ['120\uFF1A8', { line: 120, column: 8 }],
    ['120\uFF0C8', { line: 120, column: 8 }],
    ['120 : 8', { line: 120, column: 8 }]
  ])('%s', (text, want) => expect(parseLineSpec(text)).toEqual(want))

  it.each(['', 'foo', '12a', '-3', '12:', ':8', '1:2:3'])('「%s」念不出来', (text) => expect(parseLineSpec(text)).toBeNull())
})

describe('改过的地方', () => {
  /** 十个字一行。 */
  const lineOf = (at: number): number => Math.floor(at / 10)
  const put = (at: number, text: string, cut = 0): { rangeOffset: number; rangeLength: number; text: string } => ({
    rangeOffset: at,
    rangeLength: cut,
    text
  })

  it('接着打的一段算一处,停在最后那个字后面', () => {
    const one = addSpot([], [put(100, 'a')], lineOf)
    expect(addSpot(one, [put(101, 'b')], lineOf)).toEqual([102])
  })

  it('前面加了字、删了字,后面记着的跟着挪;后面的改动不影响前面的', () => {
    expect(addSpot([500], [put(100, 'abc')], lineOf)).toEqual([503, 103])
    expect(addSpot([500], [put(100, '', 7)], lineOf)).toEqual([493, 100])
    expect(addSpot([100], [put(500, 'abc')], lineOf)).toEqual([100, 503])
  })

  it('那一处整个被换掉了,落在换上去的那段末尾', () => {
    expect(addSpot([300], [put(700, 'x'), put(290, 'hello', 20)], lineOf)).toEqual([295, 686])
  })

  it('光标停在哪一处就从哪一处接着数,不在任何一处上就从最近那处数起', () => {
    const spots = [10, 200, 400]
    expect(stepSpot(spots, 33, 1)).toBe(400)
    expect(stepSpot(spots, 33, 2)).toBe(200)
    expect(stepSpot(spots, 400, 1)).toBe(200)
    expect(stepSpot(spots, 10, 1)).toBeNull()
    expect(stepSpot(spots, 200, -1)).toBe(400)
    expect(stepSpot([], 0, 1)).toBeNull()
  })
})
