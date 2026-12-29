// key-arrival-probe 的清单怎么取、怎么读。那支只在 Mac 上跑、又不判红绿:这里判错的话,打出来的是一张
// 看着像模像样的错清单,没有别的东西会红。
import { describe, expect, it } from 'vitest'
import { DEFAULT_LEADER_KEYS, LEADER_ROOTS } from '../src/shared/leader'
import { DIRECT_ALIASES, PATH_ALIASES } from '../src/shared/key-aliases'
import { defaultKeybindings } from '../src/shared/store'
import { arrivalKeys, arrivalReport, blame, landed, OK, pretty, table } from './key-arrival-list.mjs'
import { appleKey } from './realkeys.mjs'

const real = () =>
  arrivalKeys({
    direct: defaultKeybindings('darwin'),
    aliases: DIRECT_ALIASES,
    roots: LEADER_ROOTS,
    paths: [...Object.values(DEFAULT_LEADER_KEYS), ...PATH_ALIASES.map((a) => a.path)]
  })
const small = (over) => arrivalKeys({ direct: {}, aliases: [], roots: [], paths: [], ...over })

describe('要按哪些键', () => {
  it('四张表都进来,同一记只按一次,空着的不按', () => {
    const got = small({
      direct: { copy: 'alt+w', none: '', send: 'enter' },
      aliases: [{ key: 'alt+w', action: 'copy2' }, { key: 'f3', action: 'macro' }],
      roots: [{ sig: 'ctrl+x' }],
      paths: ['ctrl+x ctrl+s', 'ctrl+x k', 'v shift+p']
    })
    expect(got.map((k) => k.sig)).toEqual(['alt+w', 'enter', 'f3', 'ctrl+x', 'ctrl+s'])
  })
  it('整族数字摊成 1–9', () => {
    expect(small({ direct: { tab: 'meta+num' } }).map((k) => k.sig)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `meta+${n}`))
  })
  it('数字参数还多一个 0', () => {
    expect(small({ direct: { 'digit-argument': 'ctrl+num' } }).map((k) => k.sig)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 0].map((n) => `ctrl+${n}`))
    expect(real().map((k) => k.sig)).toEqual(expect.arrayContaining(['ctrl+0', 'ctrl+-']))
  })
  it('★ 退出、隐藏、关窗、最小化:表里有也不按', () => {
    const danger = ['meta+q', 'meta+h', 'meta+alt+h', 'meta+alt+w', 'meta+shift+w', 'meta+m']
    expect(small({ direct: Object.fromEntries(danger.map((s) => [s, s])), aliases: danger.map((key) => ({ key, action: key })) })).toEqual([])
  })
  it('爱被全局占走的那几记标出来,退格不算', () => {
    const risky = small({ direct: { a: 'ctrl+num', b: 'ctrl+space', c: 'alt+backspace', d: 'f4', e: 'meta+1', f: 'ctrl+alt+space', g: 'ctrl+shift+1' } })
    expect(risky.filter((k) => !k.risky).map((k) => k.sig)).toEqual(['alt+backspace', 'meta+1', 'ctrl+shift+1'])
  })
  it('★ ⌃方向键出厂归系统切桌面,也放最后;⌘ ⌥ 的方向键不算', () => {
    const got = small({ paths: ['ctrl+x ctrl+arrowleft', 'ctrl+x ctrl+arrowright', 'ctrl+x ctrl+arrowup', 'ctrl+x ctrl+arrowdown', 'v alt+arrowleft', 'v meta+arrowright'] })
    expect(got.filter((k) => !k.risky).map((k) => k.sig)).toEqual(['ctrl+x', 'alt+arrowleft', 'meta+arrowright'])
    expect(real().filter((k) => /^ctrl\+arrow/.test(k.sig)).map((k) => k.risky)).toEqual([true, true])
  })
  it('真的那几张表:每一记都写得成 AppleScript,主要的都在', () => {
    const keys = real()
    for (const k of keys) expect(() => appleKey(k.sig), k.sig).not.toThrow()
    expect(keys.map((k) => k.sig)).toEqual(expect.arrayContaining(['alt+m', 'ctrl+x', 'ctrl+c', 'ctrl+space', 'meta+z', 'f3']))
    expect(keys.length).toBeGreaterThan(120)
  })
})

describe('一记落在哪儿', () => {
  it('两头都是这一记才算到', () => {
    expect(landed('ctrl+l', { main: 'ctrl+l', page: 'ctrl+l' })).toBe(OK)
    expect(landed('ctrl+l', {})).toBe('没到')
    expect(landed('ctrl+l', { main: 'ctrl+l' })).toBe('到了主进程,没到页面')
    expect(landed('ctrl+l', { page: 'ctrl+l' })).toBe('到了页面,没到主进程')
  })
  it('到的是别的键要说出来,哪一头变的都算', () => {
    expect(landed('alt+t', { main: 'alt+y', page: 'alt+y' })).toBe('变成了 ⌥Y')
    expect(landed('alt+t', { main: 'alt+t', page: 't' })).toBe('变成了 T')
  })
  it('进了组字不说成「变成了 PROCESS」', () => {
    expect(landed('n', { main: 'n', page: 'process', composing: true })).toBe('到了,但进了组字')
  })
  it('★ 到是到了,可输入法跟着被切走、焦点被拿走 —— 不算到', () => {
    const at = { main: 'ctrl+space', page: 'ctrl+space' }
    expect(landed('ctrl+space', { ...at, source: 'ABC' })).toBe('到;输入法被切到 ABC')
    expect(landed('ctrl+space', { lost: true })).toBe('没到;键盘焦点被别的窗口拿走')
  })
})

describe('两列并排', () => {
  it('多半是谁拿走的', () => {
    expect(blame(OK, OK)).toBe('')
    expect(blame('没到', OK)).toBe('输入法')
    expect(blame('没到', '没到')).toBe('系统、别的软件,或 Electron 自己')
    expect(blame(OK, '没到')).toBe('只在 ABC 下这样')
    expect(blame('没到', '变成了 ⌥Y')).toBe('两边不一样,分开看')
    expect(blame('没到', undefined)).toBe('')
  })
  it('只列有出入的;半路停下的不混进「都到了」', () => {
    const keys = ['ctrl+l', 'ctrl+u', 'ctrl+k', 'ctrl+1'].map((sig) => ({ sig, what: sig }))
    const his = new Map([['ctrl+l', OK], ['ctrl+u', '没到'], ['ctrl+k', OK]])
    const text = arrivalReport(keys, [{ name: '鼠须管', seen: his }, { name: 'ABC', seen: new Map([['ctrl+l', OK]]) }])
    const lines = text.split('\n')
    expect(lines[1]).toMatch(/^⌃U +ctrl\+u +没到 +没按$/)
    expect(lines.filter((l) => l.startsWith('⌃'))).toHaveLength(1)
    expect(text).toContain('两边都到了的 1 记:⌃L')
    expect(text).toContain('没有按完的 2 记:⌃K  ⌃1')
  })
  it('只有一列时不写「两边」,也不猜是谁', () => {
    const text = arrivalReport([{ sig: 'f3', what: '宏' }, { sig: 'f4', what: '宏' }], [{ name: 'ABC', seen: new Map([['f3', '没到'], ['f4', OK]]) }])
    expect(text).not.toMatch(/两边|推断/)
    expect(text).toContain('\n到了的 1 记:F4')
  })
  it('中文算两格,列对得齐', () => {
    const [a, b] = table([['键', '中文', 'x'], ['ab', 'abcd', 'y']]).split('\n')
    expect(a).toBe('键  中文  x')
    expect(b).toBe('ab  abcd  y')
  })
  it('键帽', () => expect(pretty('ctrl+x ctrl+alt+shift+5')).toBe('⌃X ⌃⌥⇧5'))
})
