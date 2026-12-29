// 连按态:认哪几个键、怎么退。退错的两种坏法都没有报错 —— 该退没退,后面打的字被吃掉;
// 退了却把那一记吞了,正事少做一步。

import { describe, expect, it } from 'vitest'
import { DEFAULT_LEADER_KEYS, isValidLeaderStep } from './leader'
import { PATH_ALIASES } from './key-aliases'
import { KEYBIND_ACTIONS, type KeybindAction } from './store'
import {
  resolveTransientKey,
  STAY_AFTER,
  TRANSIENT_ENTRIES,
  TRANSIENTS,
  type TransientId,
  type TransientPress
} from './transient'

const IDS = Object.keys(TRANSIENTS) as TransientId[]
const press = (id: TransientId, sig: string, over: Partial<TransientPress> = {}): ReturnType<typeof resolveTransientKey> =>
  resolveTransientKey(id, { sig, digit: null, repeat: false, cancelSig: 'ctrl+g', ...over })

describe('★ 几张表', () => {
  it.each(IDS)('%s:键合法、不重样,动作都在册', (id) => {
    const sigs = TRANSIENTS[id].keys.flatMap((k) => [...k.sigs, ...(k.also ?? [])])
    expect(new Set(sigs).size, '同一个键写了两遍').toBe(sigs.length)
    for (const s of sigs) expect(isValidLeaderStep(s), s).toBe(true)
    if (TRANSIENTS[id].q) expect(sigs, 'q 是退出').not.toContain('q')
    for (const k of TRANSIENTS[id].keys) expect(KEYBIND_ACTIONS).toContain(k.action)
  })

  it('每个态都有一条按得到的路进去', () => {
    const byCommand = (Object.keys(STAY_AFTER) as KeybindAction[]).filter((a) => DEFAULT_LEADER_KEYS[a])
    const reachable = new Set([...byCommand.map((a) => STAY_AFTER[a]), ...PATH_ALIASES.map((p) => p.stay)])
    for (const id of IDS) expect(reachable.has(id), id).toBe(true)
  })

  it('入口那几条都留得下来;普通的 ⌥M t l、⌥M k k 不留', () => {
    for (const [a, id] of Object.entries(TRANSIENT_ENTRIES)) expect(STAY_AFTER[a as KeybindAction]).toBe(id)
    for (const a of ['next-tab', 'prev-tab', 'close-tab', 'macro-play'] as const) expect(STAY_AFTER[a]).toBeUndefined()
  })
})

describe('★ 认的键', () => {
  it('标签:[ ] n p 和方向键前后切,d 关,u 找回,数字直达', () => {
    const want: [string, KeybindAction][] = [
      [']', 'next-tab'],
      ['n', 'next-tab'],
      ['arrowright', 'next-tab'],
      ['[', 'prev-tab'],
      ['p', 'prev-tab'],
      ['shift+n', 'prev-tab'],
      ['arrowleft', 'prev-tab'],
      ['d', 'close-tab'],
      ['u', 'reopen-tab']
    ]
    for (const [sig, action] of want) expect(press('tabs', sig), sig).toEqual({ kind: 'fire', action, digit: null })
    expect(press('tabs', '3', { digit: 3 })).toEqual({ kind: 'fire', action: 'select-tab', digit: 3 })
    // ⌘3 是它自己的命令,不是「第 3 个」。
    expect(press('tabs', 'meta+3', { digit: 3 })).toEqual({ kind: 'exit', retry: true })
  })

  it('字号与缩放:+ = k 大,- _ j 小,0 还原', () => {
    for (const s of ['shift+=', '=', 'k']) {
      expect(press('font', s)).toMatchObject({ action: 'font-bigger' })
      expect(press('zoom', s)).toMatchObject({ action: 'zoom-in' })
    }
    for (const s of ['-', 'shift+-', 'j']) {
      expect(press('font', s)).toMatchObject({ action: 'font-smaller' })
      expect(press('zoom', s)).toMatchObject({ action: 'zoom-out' })
    }
    expect(press('font', '0')).toMatchObject({ action: 'font-reset' })
    expect(press('zoom', '0')).toMatchObject({ action: 'zoom-reset' })
  })

  it('★ 字号:从 ⌃X ⌃+ 进来手还按着 ⌃,接着按照样认;⌃⇧- 不认(那是撤销)', () => {
    for (const s of ['ctrl+shift+=', 'ctrl+=']) expect(press('font', s), s).toMatchObject({ kind: 'fire', action: 'font-bigger' })
    expect(press('font', 'ctrl+-')).toMatchObject({ kind: 'fire', action: 'font-smaller' })
    expect(press('font', 'ctrl+0')).toMatchObject({ kind: 'fire', action: 'font-reset' })
    expect(press('font', 'ctrl+shift+-')).toEqual({ kind: 'exit', retry: true })
    // 界面缩放没有带 ⌃ 的入口,那几记照旧是别人的。
    expect(press('zoom', 'ctrl+=')).toEqual({ kind: 'exit', retry: true })
  })

  it('风格包:n → 下一套,N p ← 上一套', () => {
    for (const s of ['n', 'arrowright']) expect(press('skin', s), s).toMatchObject({ kind: 'fire', action: 'next-skin' })
    for (const s of ['shift+n', 'p', 'arrowleft']) expect(press('skin', s), s).toMatchObject({ kind: 'fire', action: 'prev-skin' })
  })

  it('宽高:[ ] 管左右,{ } 管上下', () => {
    expect(['[', ']', 'shift+[', 'shift+]'].map((s) => press('pane', s))).toMatchObject(
      ['pane-narrower', 'pane-wider', 'pane-shorter', 'pane-taller'].map((action) => ({ kind: 'fire', action }))
    )
  })

  it('⌥M x 那几个:键照 indent-rigidly-map 和 Spacemacs 的三个态,一个不多一个不少', () => {
    const keysOf = (id: TransientId): Record<string, string> =>
      Object.fromEntries(TRANSIENTS[id].keys.flatMap((k) => k.sigs.map((s) => [s, k.action])))
    const [left, right, left4, right4] = ['left', 'right', 'left-to-tab-stop', 'right-to-tab-stop'].map((d) => `indent-rigidly-${d}`)
    expect(keysOf('indent')).toEqual({
      arrowleft: left,
      h: left,
      arrowright: right,
      l: right,
      tab: right,
      'shift+arrowleft': left4,
      'shift+h': left4,
      'shift+arrowright': right4,
      'shift+l': right4
    })
    const drag = (dir: string, ...sigs: string[]): Record<string, string> =>
      Object.fromEntries(sigs.map((s) => [s, `drag-stuff-${dir}`]))
    expect(keysOf('drag')).toEqual({
      ...drag('down', 'j', 'shift+j', 'arrowdown'),
      ...drag('up', 'k', 'shift+k', 'arrowup'),
      ...drag('left', 'h', 'shift+h', 'arrowleft'),
      ...drag('right', 'l', 'shift+l', 'arrowright')
    })
    expect(keysOf('inflect')).toEqual({ i: 'string-inflection-all-cycle' })
    expect(keysOf('multiline')).toEqual({ n: 'multi-line' })
  })
})

describe('★ 怎么退', () => {
  it.each(IDS)('%s:别的键退出并照常执行;Esc 和取消键只退出', (id) => {
    for (const s of ['g', 'ctrl+n', 'meta+w', 'enter']) expect(press(id, s), s).toEqual({ kind: 'exit', retry: true })
    for (const s of ['escape', 'ctrl+g']) expect(press(id, s), s).toEqual({ kind: 'exit', retry: false })
    // 取消键改过就认改过的。
    expect(press(id, 'meta+.', { cancelSig: 'meta+.' })).toEqual({ kind: 'exit', retry: false })
    // 取消键被清空:不能把随便哪一记都当成它。
    expect(press(id, 'g', { cancelSig: '' })).toEqual({ kind: 'exit', retry: true })
  })

  it('q 只在那几张标了它的态里是退出;⌃X z、⌃X e 之后它就是一个 q', () => {
    for (const id of IDS) expect(press(id, 'q'), id).toEqual({ kind: 'exit', retry: !TRANSIENTS[id].q })
    expect(TRANSIENTS.repeat.q || TRANSIENTS.macro.q).toBe(false)
  })
})

describe('★ 按住不放', () => {
  it('调宽、放大、换标签一直走;关标签、数字、重放宏只算一下', () => {
    for (const [id, s] of [['pane', ']'], ['zoom', '='], ['tabs', 'n'], ['repeat', 'z']] as const) {
      expect(press(id, s, { repeat: true }), `${id} ${s}`).toMatchObject({ kind: 'fire' })
    }
    for (const [id, s] of [['tabs', 'd'], ['tabs', 'u'], ['macro', 'e'], ['zoom', '0']] as const) {
      expect(press(id, s, { repeat: true }), `${id} ${s}`).toEqual({ kind: 'stay' })
    }
    expect(press('tabs', '3', { digit: 3, repeat: true })).toEqual({ kind: 'stay' })
  })

  it('挪缩进、挪行一直走;⌥M x ⇥ 的那一记 ⇥ 没松手不算', () => {
    for (const [id, s] of [['indent', 'arrowright'], ['indent', 'h'], ['drag', 'j'], ['drag', 'arrowup']] as const) {
      expect(press(id, s, { repeat: true }), `${id} ${s}`).toMatchObject({ kind: 'fire' })
    }
    for (const [id, s] of [['indent', 'tab'], ['inflect', 'i'], ['multiline', 'n']] as const) {
      expect(press(id, s, { repeat: true }), `${id} ${s}`).toEqual({ kind: 'stay' })
    }
  })

  it('把人带进来的那一记还没松手(⌥M t . 的「.」):吞掉,不退出', () => {
    expect(press('tabs', '.', { repeat: true })).toEqual({ kind: 'stay' })
    expect(press('font', 'x', { repeat: true })).toEqual({ kind: 'stay' })
  })
})
