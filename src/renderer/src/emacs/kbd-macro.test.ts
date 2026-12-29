// 键盘宏的闸。
//
// 重点在两条**一旦改反就会安静地出错**的语义:
//   · 存档里一步不认识就**整条丢掉**,不是跳过那一步继续(少一步的宏跑的不是同一件事)
//   · 遇错**停下并说清停在哪** —— "一半生效一半没生效而用户以为全做了"是最坏的失效

import { describe, expect, it, vi } from 'vitest'
import {
  MACRO_MAX_REPEAT,
  MACRO_MAX_STEPS,
  appendStep,
  clampRepeat,
  coerceMacros,
  describeMacro,
  hitsAhead,
  runMacro,
  saveMacro,
  searchStep,
  shiftMark,
  type Macro,
  type MacroStep
} from './kbd-macro'
import type { CommandId } from '../../../shared/commands'

const cmd = (id: string): MacroStep => ({ kind: 'command', id: id as CommandId })
const text = (s: string): MacroStep => ({ kind: 'text', text: s })

describe('appendStep —— 录制', () => {
  it('按顺序追加', () => {
    let steps: MacroStep[] = []
    steps = appendStep(steps, cmd('new-tab'))
    steps = appendStep(steps, cmd('close-tab'))
    expect(steps).toEqual([cmd('new-tab'), cmd('close-tab')])
  })

  it('★ 不去重 —— 连按两次同一条就是两步(「新建三个标签」正是这么录的)', () => {
    let steps: MacroStep[] = []
    steps = appendStep(steps, cmd('new-tab'))
    steps = appendStep(steps, cmd('new-tab'))
    expect(steps).toHaveLength(2)
  })

  it(`★ 封顶 ${MACRO_MAX_STEPS} 步 —— 防的是"忘了停止录制"`, () => {
    let steps: MacroStep[] = []
    for (let i = 0; i < MACRO_MAX_STEPS + 50; i++) steps = appendStep(steps, cmd('new-tab'))
    expect(steps).toHaveLength(MACRO_MAX_STEPS)
  })

  it('连着打的字合成一步,隔着一条命令就分开', () => {
    const steps = [text('你'), text('好 a'), cmd('new-tab'), text('b')].reduce<MacroStep[]>(appendStep, [])
    expect(steps).toEqual([text('你好 a'), cmd('new-tab'), text('b')])
  })

  it('退格抵掉刚打的那个字(按字不按 UTF-16);抵光了那一步就没了;多出来的留着', () => {
    const type = (...s: string[]): MacroStep[] => s.map(text).reduce<MacroStep[]>(appendStep, [])
    expect(type('ab', '\b', 'c')).toEqual([text('ac')])
    expect(type('a😀', '\b')).toEqual([text('a')])
    expect(type('a', '\b')).toEqual([])
    expect(type('a', '\b', '\b', '\b')).toEqual([text('\b\b')])
    expect(type('\x7f', '\b'), '往后删的那个字退格抵不掉').toEqual([text('\x7f\b')])
  })

  it('到了封顶,打的字还接得上最后那一步', () => {
    const full = Array.from({ length: MACRO_MAX_STEPS }, () => text('a'))
    expect(appendStep(full, text('b')).at(-1)).toEqual(text('ab'))
  })
})

describe('coerceMacros —— 存档不可信', () => {
  it('正常的留下', () => {
    const raw = [{ name: '起三个标签', steps: [{ kind: 'command', id: 'new-tab' }] }]
    expect(coerceMacros(raw)).toEqual([{ name: '起三个标签', steps: [cmd('new-tab')] }])
  })

  it('★★ 一步不认识就**整条丢掉** —— 少一步的宏跑的不是同一件事', () => {
    const raw = [
      {
        name: '半坏的',
        steps: [{ kind: 'command', id: 'new-tab' }, { kind: 'command', id: '早就删掉的命令' }]
      }
    ]
    expect(coerceMacros(raw), '不能只丢那一步、留下一个"看起来能跑"的宏').toEqual([])
  })

  it('带着数字的那一步存得住,描述里看得见;数字不对的整条丢', () => {
    const steps = [{ kind: 'command', id: 'next-tab', n: 3 }]
    const [m] = coerceMacros([{ name: 'x', steps }])
    expect(m.steps).toEqual(steps)
    expect(describeMacro(m)).toMatch(/^「.+」 ×3$/)
    const minus = { ...steps[0], n: -3 }
    const bare = { ...steps[0], n: 4, bare: true }
    const [two] = coerceMacros([{ name: 'x', steps: [minus, bare] }])
    expect(two.steps, '负数、光一个 ⌃U 也存得住').toEqual([minus, bare])
    expect(describeMacro(two)).toMatch(/^「.+」 ×-3 → 「.+」\(⌃U\)$/)
    for (const n of [-1e9, 1.5, '3', null, 1e9]) {
      expect(coerceMacros([{ name: 'x', steps: [{ kind: 'command', id: 'next-tab', n }] }]), String(n)).toEqual([])
    }
  })

  it('空着回车的答法(对齐每一段空白)存得住;⌥Z 答空的是坏的', () => {
    const steps = [{ kind: 'command', id: 'align-repeat', text: '' }]
    expect(coerceMacros([{ name: 'a', steps }])).toEqual([{ name: 'a', steps }])
    expect(coerceMacros([{ name: 'a', steps: [{ kind: 'command', id: 'zap-to-char', text: '' }] }])).toEqual([])
  })

  it('空步骤的宏不留', () => {
    expect(coerceMacros([{ name: '空的', steps: [] }])).toEqual([])
  })

  it('形状不对的整条跳过,不抛', () => {
    expect(coerceMacros([null, 42, { name: 1, steps: [] }, { steps: [] }])).toEqual([])
    expect(coerceMacros(null)).toEqual([])
    expect(coerceMacros('macros')).toEqual([])
  })

  it('打的字、搜索、编号那一族都存得住;形状不对的整条丢', () => {
    const steps = [
      { kind: 'text', text: '好\b' },
      { kind: 'search', text: 'foo', dir: 'forward', n: 2 },
      { kind: 'search', text: 'foo', dir: 'backward', n: 1, start: true },
      { kind: 'command', id: 'select-tab', digit: 3 },
      { kind: 'command', id: 'next-line', n: 0 }
    ]
    expect(coerceMacros([{ name: 'x', steps }])[0]?.steps).toEqual(steps)
    for (const bad of [
      { kind: 'text', text: '' },
      { kind: 'text', text: 3 },
      { kind: 'search', text: '', dir: 'forward', n: 1 },
      { kind: 'search', text: 'a', dir: 'up', n: 1 },
      { kind: 'search', text: 'a', dir: 'forward', n: 0 },
      { kind: 'command', id: 'select-tab', digit: 0 }
    ])
      expect(coerceMacros([{ name: 'x', steps: [bad] }]), JSON.stringify(bad)).toEqual([])
  })

  it('★ 不认识的步骤类型整条丢掉', () => {
    expect(coerceMacros([{ name: 'x', steps: [{ kind: 'insert', text: 'hi' }] }])).toEqual([])
    expect(coerceMacros([{ name: 'x', steps: [{ kind: 'command' }] }])).toEqual([])
  })
})

describe('saveMacro', () => {
  it('同名覆盖,最新的排最前', () => {
    const list: Macro[] = [{ name: 'a', steps: [cmd('new-tab')] }]
    const out = saveMacro(list, { name: 'a', steps: [cmd('close-tab')] })
    expect(out).toHaveLength(1)
    expect(out[0].steps).toEqual([cmd('close-tab')])
  })

  it('名字是空白的不存 —— 没名字的宏在列表里没法认', () => {
    expect(saveMacro([], { name: '   ', steps: [cmd('new-tab')] })).toEqual([])
  })

  it('名字两头的空白掐掉', () => {
    expect(saveMacro([], { name: '  甲  ', steps: [cmd('new-tab')] })[0].name).toBe('甲')
  })
})

describe('clampRepeat', () => {
  it('负数 / NaN / 非数字 一律当 1', () => {
    for (const v of [-3, NaN, '5', null, undefined]) expect(clampRepeat(v)).toBe(1)
  })
  it('0 = 放到出错为止,也就是放满上限', () => {
    expect(clampRepeat(0)).toBe(MACRO_MAX_REPEAT)
  })
  it(`封顶 ${MACRO_MAX_REPEAT}`, () => {
    expect(clampRepeat(99999)).toBe(MACRO_MAX_REPEAT)
  })
  it('小数取整', () => {
    expect(clampRepeat(3.9)).toBe(3)
  })
})

describe('runMacro', () => {
  const M: Macro = { name: 'm', steps: [cmd('new-tab'), cmd('git-push'), cmd('close-tab')] }

  it('全跑完:每一步都过,遍数对得上', async () => {
    const run = vi.fn().mockResolvedValue(null)
    const r = await runMacro(M, 3, run)
    expect(r).toEqual({ done: 3, stoppedRound: null, stoppedAt: null, reason: null })
    expect(run).toHaveBeenCalledTimes(9)
  })

  it('★★ 中途失败就**停下**,而且说清停在第几遍第几步', async () => {
    let n = 0
    const r = await runMacro(M, 5, () => {
      n++
      return n === 5 ? '到头了' : null // 第二遍的第二步失败
    })
    expect(r.stoppedRound).toBe(2)
    expect(r.stoppedAt).toBe(2)
    expect(r.done, '完整跑完的只有第一遍').toBe(1)
    expect(r.reason).toBe('到头了')
  })

  it('给函数就每遍开始前问它还有没有,没有了就收工', async () => {
    let left = 2
    const run = vi.fn().mockReturnValue(null)
    const r = await runMacro(M, () => left-- > 0, run)
    expect(r).toEqual({ done: 2, stoppedRound: null, stoppedAt: null, reason: null })
    expect(run).toHaveBeenCalledTimes(6)
  })

  it('★ 执行器抛异常等同于失败,不把异常漏出去', async () => {
    const r = await runMacro(M, 1, () => {
      throw new Error('炸了')
    })
    expect(r.stoppedAt).toBe(1)
    expect(r.done).toBe(0)
  })

  it('⌃U 0:一直放到出错;永远不出错的停在上限', async () => {
    let n = 0
    expect(await runMacro(M, 0, () => (++n > 100 ? '到头了' : null))).toMatchObject({ done: 33, stoppedRound: 34, stoppedAt: 2 })
    expect(await runMacro(M, 0, () => null)).toMatchObject({ done: MACRO_MAX_REPEAT, stoppedAt: null })
  })

  it('空宏:直接算跑完(没有步骤 = 没有能失败的东西)', async () => {
    const r = await runMacro({ name: 'e', steps: [] }, 2, () => '不该来')
    expect(r).toMatchObject({ done: 2, stoppedAt: null })
  })
})

describe('describeMacro', () => {
  it('前三步 + 总数', () => {
    const m: Macro = {
      name: 'm',
      steps: [cmd('new-tab'), cmd('close-tab'), cmd('git-push'), cmd('git-pull')]
    }
    const s = describeMacro(m)
    expect(s.split(' → ')).toHaveLength(4)
    expect(s).toContain('共 4 步')
  })

  it('字和搜索看得出写了什么,退格、换行画成符号,太长就截', () => {
    const steps: MacroStep[] = [text('a\n\b\x7f'), { kind: 'search', text: 'foo', dir: 'backward', n: 1 }, text('字'.repeat(30))]
    expect(describeMacro({ name: 'm', steps })).toBe(`打字「a⏎⌫⌦」 → 往上找「foo」 → 打字「${'字'.repeat(16)}…」`)
  })

  it('空的说空的', () => {
    expect(describeMacro({ name: 'e', steps: [] })).toBe('空的')
  })
})

describe('搜索那一步:记第几处,放的时候数得回来', () => {
  //              0   4   8   12
  const hits = [0, 4, 8, 12]
  const at = (from: number, to: number, edge: 'start' | 'end'): unknown => {
    const s = searchStep('foo', hits, from, to, edge)
    if (!s) return null
    expect(hitsAhead(hits, from, s)[s.n - 1], '放出来得是同一处').toBe(to)
    return [s.dir, s.n, !!s.start]
  }

  it('往后找:光标正落在一处上,那一处算第一个(isearch 打第一个字就停在原地)', () => {
    expect(at(4, 4, 'end')).toEqual(['forward', 1, false])
    expect(at(5, 12, 'end')).toEqual(['forward', 2, false])
  })

  it('往前找:整个落在光标前面的才算', () => {
    expect(at(8, 4, 'start')).toEqual(['backward', 1, false])
    expect(at(12, 0, 'start')).toEqual(['backward', 3, false])
  })

  it('swoop 停在开头:往后走的不算光标脚下那一处;光标在字中间时往前走回到它的开头', () => {
    expect(at(4, 12, 'start')).toEqual(['forward', 2, true])
    expect(at(5, 4, 'start')).toEqual(['backward', 1, true])
  })

  it('绕回文首才找到的说不出来', () => {
    expect(at(9, 0, 'end')).toBeNull()
    expect(at(0, 2, 'start'), '不在命中里').toBeNull()
  })
})

describe('每行放一遍:记着的位置跟着字走', () => {
  const was = 'aa\nbb\ncc'

  it('改的是前面那一行:后面的跟着挪', () => {
    expect(shiftMark(was, 'xaa\nbb\ncc', 3, 0)).toBe(4)
    expect(shiftMark(was, 'a\nbb\ncc', 3, 0)).toBe(2)
    expect(shiftMark(was, 'aa\nnew\nbb\ncc', 3, 2), '这一行后面多出一行').toBe(7)
  })

  it('正好在它那儿插的字归它后面(emacs 的 marker 默认不跟着插进来的字走)', () => {
    expect(shiftMark(was, 'aa\nXbb\ncc', 3, 3)).toBe(3)
  })

  it('改的是它后面的:不动', () => {
    expect(shiftMark(was, 'aa\nbb\nccZ', 3, 8)).toBe(3)
  })

  it('把它盖住了:停在改动的末尾', () => {
    expect(shiftMark(was, 'a\ncc', 4, 0)).toBe(1)
  })
})
