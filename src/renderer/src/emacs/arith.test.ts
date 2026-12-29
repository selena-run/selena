import { describe, expect, it } from 'vitest'
import { calc } from './arith'

describe('calc', () => {
  it('★ 先乘除后加减,** 从右往左,括号优先', () => {
    for (const [src, want] of [
      ['1 + 2 * 3', 7],
      ['(1 + 2) * 3', 9],
      ['10 - 3 - 2', 5],
      ['100 / 5 / 2', 10],
      ['10 % 4 * 3', 6],
      ['2 ** 3 ** 2', 512],
      ['2 * 3 ** 2', 18],
      ['(1 + 2) ** 2', 9],
      ['3 * 86400 / 60', 4320],
      ['.5 + 1.', 1.5],
      ['  7\n+ 8  ', 15]
    ] as const)
      expect(calc(src), src).toBe(want)
  })

  it('正负号:打头的、连着减号的、指数上的', () => {
    for (const [src, want] of [
      ['-5 + 2', -3],
      ['5 - -3', 8],
      ['5--3', 8],
      ['2 * -3', -6],
      ['-(2 + 3)', -5],
      ['2 ** -1', 0.5],
      ['(-2) ** 2', 4],
      ['-(2 ** 2)', -4]
    ] as const)
      expect(calc(src), src).toBe(want)
  })

  it('★ 有两种读法的不猜', () => {
    for (const src of ['-2 ** 2', '2 ** -1 ** 2', '3 - -2 ** 2']) expect(calc(src), src).toMatch(/两种读法/)
    expect(calc('3 - 2 ** 2'), '这个减号是运算,只有一种读法').toBe(-1)
  })

  it('★ 不是算式的说清是哪一种不行,一律不给数', () => {
    for (const src of ['1 + a', '1,234 + 1', '3 × 4', '0x10', '1e3', 'alert(1)', '3 * 4 = 12']) expect(calc(src), src).toMatch(/认不出来/)
    for (const src of ['', '1 +', '* 2', '1 2', '1.2.3', '2(3)', '(1', '1)', '()', '3 * * 4', '10 // 2', '3 /* 4 */', '/3/']) {
      expect(calc(src), src).toMatch(/解析不了/)
    }
    for (const src of ['1/0', '-1/0', '0/0', '5 % 0', '9 ** 999']) expect(calc(src), src).toMatch(/有限的数/)
    expect(calc('('.repeat(200_000) + '1' + ')'.repeat(200_000)), '套得太深也只是说算不了').toMatch(/解析不了/)
  })
})
