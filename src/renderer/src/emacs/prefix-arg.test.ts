// `C-u` 前缀参数的闸。
//
// 这台状态机会**吃掉裸数字键**,所以它错了的表现是"打字时数字打不出来"——
// 一个非常显眼但极难归因的坏法。下面每一条都在钉它什么时候该吃、什么时候该放。

import { describe, expect, it } from 'vitest'
import {
  argValue,
  describeArg,
  finishArg,
  isArgDigit,
  PREFIX_ARG_MAX,
  pressDigit,
  pressDigitKey,
  pressMinus,
  pressMinusKey,
  pressUniversal,
  type PrefixArg
} from './prefix-arg'

const key = (k: string, mods: Partial<Record<'ctrl' | 'meta' | 'alt' | 'shift', boolean>> = {}): {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
} => ({
  key: k,
  ctrlKey: !!mods.ctrl,
  metaKey: !!mods.meta,
  altKey: !!mods.alt,
  shiftKey: !!mods.shift
})

describe('⌃U 本身', () => {
  it('一次是 4,两次是 16,三次是 64(emacs 的原样)', () => {
    let a = pressUniversal(null)
    expect(argValue(a)).toBe(4)
    a = pressUniversal(a)
    expect(argValue(a)).toBe(16)
    a = pressUniversal(a)
    expect(argValue(a)).toBe(64)
  })

  it('不会涨到把界面卡住', () => {
    let a = pressUniversal(null)
    for (let i = 0; i < 20; i++) a = pressUniversal(a)
    expect(argValue(a)).toBe(PREFIX_ARG_MAX)
  })

  // `C-u 6 C-u 1` 插六个 1:第二个 ⌃U 说的是「参数到此为止」,给要插数字的人用。
  it('打过数字之后再按 ⌃U:数字留着,参数收口;再按一次才重新开始', () => {
    let a = pressDigit(pressUniversal(null), 7)
    a = pressUniversal(a)
    expect(argValue(a), '不是 28,也不是重来的 4').toBe(7)
    expect(a.closed).toBe(true)
    expect(argValue(pressUniversal(a))).toBe(4)
  })
})

// 期望值全是真 Emacs 29.3 跑出来的(`emacs -Q --batch`,看 current-prefix-arg)。
describe('负号', () => {
  const minus = pressMinus(pressUniversal(null))!

  it('光一个 ⌃U - 是 -1,不是 -4', () => {
    expect(argValue(minus)).toBe(-1)
  })

  it('后面接数字就是负几;打头的 0 不算数', () => {
    expect(argValue(pressDigit(minus, 3))).toBe(-3)
    expect(argValue(pressDigit(pressDigit(minus, 0), 5))).toBe(-5)
    expect(argValue(pressDigit(minus, 0))).toBe(-1)
  })

  it('⌃U - ⌃U 是 -4', () => {
    expect(argValue(pressUniversal(minus))).toBe(-4)
  })

  it('再打一个负号:等于没按过 ⌃U', () => {
    expect(pressMinus(minus)).toBeNull()
  })

  it('数字后面的 - 不是负号,是要插的字', () => {
    expect(pressMinus(pressDigit(pressUniversal(null), 5))).toBeUndefined()
  })
})

// 每一行都是真 Emacs 29.3 按出来的(`emacs -Q`,看下一条命令的 current-prefix-arg)。null = 没有参数了。
describe('★ ⌃数字 和 ⌃- ,跟 ⌃U、裸数字混着按', () => {
  const run = (keys: string): number | null => {
    let a: PrefixArg | null = null
    for (const k of keys.split(' ')) {
      if (k === 'C-u') a = pressUniversal(a)
      else if (k === 'C--') a = pressMinusKey(a)
      else if (k.startsWith('C-')) a = pressDigitKey(a, Number(k[2]))
      else if (k === '-') a = pressMinus(a!) ?? null
      else a = pressDigit(a!, Number(k))
    }
    return a && argValue(a)
  }
  it.each<[string, number | null]>([
    ['C-5', 5],
    ['C-0', 0],
    ['C-1 C-2', 12],
    ['C-1 2', 12],
    ['C-0 C-5', 5],
    ['C-5 C-u', 5],
    ['C-5 C-u C-3', 53],
    ['C-5 C-u C-u', 4],
    ['C-1 C-u C-2 C-u C-3', 123],
    ['C-u 5 C-3', 53],
    ['C-u C-5', 5],
    ['C-u C-u C-5', 5],
    ['C-u 5 C-u C-3', 53],
    ['C-u C-0', 0],
    ['C--', -1],
    ['C-- C-5', -5],
    ['C-- 5', -5],
    ['C-- C-0', -1],
    ['C-- C-0 C-5', -5],
    ['C-5 C--', -5],
    ['C-5 C-- C-3', -53],
    ['C-- C--', null],
    ['C-- 3 C--', 3],
    ['C-- C-u', -4],
    ['C-u C--', -1],
    ['C-u - C-5', -5],
    ['C-u - C--', null],
    ['C-u C-- C--', null]
  ])('%s → %s', (keys, want) => expect(run(keys)).toBe(want))

  it('⌃5 ⌃U 之后裸的 3 是字,不接在 5 后面', () => {
    expect(pressUniversal(pressDigitKey(null, 5)).closed).toBe(true)
  })

  it('打过的数字不算「光一个 ⌃U」;到顶了停在那儿', () => {
    expect(finishArg(pressDigitKey(null, 4))).toEqual({ n: 4, given: true, bare: false })
    let a: PrefixArg | null = null
    for (let i = 0; i < 5; i++) a = pressDigitKey(a, 9)
    expect(argValue(a!)).toBe(PREFIX_ARG_MAX)
  })
})

// 好几条命令把「光一个 ⌃U」当成另一种吩咐,而不是 4。
describe('finishArg:是不是光一个 ⌃U', () => {
  const u = pressUniversal(null)
  it('只按了 ⌃U(几次都算)是,打过数字或负号就不是', () => {
    expect(finishArg(u)).toEqual({ n: 4, given: true, bare: true })
    expect(finishArg(pressUniversal(u))).toEqual({ n: 16, given: true, bare: true })
    expect(finishArg(pressDigit(u, 4))).toEqual({ n: 4, given: true, bare: false })
    expect(finishArg(pressDigit(u, 0))).toEqual({ n: 0, given: true, bare: false })
    expect(finishArg(pressMinus(u)!)).toEqual({ n: -1, given: true, bare: false })
  })
})

describe('数字', () => {
  it('一位一位地拼', () => {
    let a = pressUniversal(null)
    a = pressDigit(a, 1)
    a = pressDigit(a, 2)
    a = pressDigit(a, 5)
    expect(argValue(a)).toBe(125)
  })

  it('打头的 0 不会让它变成 0 之外的怪东西', () => {
    let a = pressUniversal(null)
    a = pressDigit(a, 0)
    expect(argValue(a)).toBe(0)
    a = pressDigit(a, 3)
    expect(argValue(a)).toBe(3)
  })

  // 停在上限而不是截断成别的数:打到第四位还在长,人多半是按住了 ——
  // 停在 999 比悄悄变成 99 好解释。
  it('超过上限就不再接受,而不是截断成别的数', () => {
    let a = pressUniversal(null)
    for (const d of [9, 9, 9]) a = pressDigit(a, d)
    expect(argValue(a)).toBe(999)
    const before = a
    a = pressDigit(a, 9)
    expect(a, '第四位该被拒掉').toEqual(before)
    expect(argValue(a)).toBe(999)
  })
})

describe('isArgDigit —— 什么时候该吃掉这一记', () => {
  it('裸数字算', () => {
    for (let d = 0; d <= 9; d++) expect(isArgDigit(key(String(d)))).toBe(d)
  })

  // ★ 带修饰键的数字**必须放行**:`⌘1`-`⌘9` 是切标签(family 那一族),
  //   被等待态吃掉的话「⌃U 之后按 ⌘3 切到第三个对话」会变成"什么都没发生"。
  it('★ 带修饰键的数字一律放行(⌘1-9 是切标签)', () => {
    expect(isArgDigit(key('3', { meta: true }))).toBeNull()
    expect(isArgDigit(key('3', { ctrl: true }))).toBeNull()
    expect(isArgDigit(key('3', { alt: true }))).toBeNull()
    expect(isArgDigit(key('3', { shift: true }))).toBeNull()
  })

  it('不是数字的一律放行', () => {
    for (const k of ['a', 'Enter', 'Escape', '/', 'ArrowDown', '']) {
      expect(isArgDigit(key(k)), k).toBeNull()
    }
  })
})

describe('describeArg —— 回显区那句话', () => {
  // 吃掉按键的状态**必须看得见**(同前缀键的提示面板)。少了它,表现就是
  // "按了 ⌃U 之后键盘不好使了"。
  it('打过数字时把数字画出来,末尾带 - 表示还在等', () => {
    let a = pressUniversal(null)
    a = pressDigit(a, 5)
    expect(describeArg(a)).toBe('C-u 5-')
  })

  it('没打数字时把当前倍数画出来', () => {
    const a = pressUniversal(null)
    expect(describeArg(a)).toContain('4')
    expect(describeArg(a).endsWith('-'), '末尾要有 -,表示还在等下一记').toBe(true)
    expect(describeArg(pressUniversal(a))).toContain('16')
  })
})
